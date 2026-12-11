#!/usr/bin/env bun
import path from "node:path";
import { fileURLToPath } from "node:url";
/**
 * og-fetcher kata — LeetCode 스타일 채점기.
 *
 * 사용법:
 *   bun scripts/kata/og-fetcher.kata.mts [내 구현 파일] [케이스 번호]
 *
 *   bun scripts/kata/og-fetcher.kata.mts                          # 참조 구현 채점
 *   bun scripts/kata/og-fetcher.kata.mts scripts/my-attempt.mts    # 내 구현 채점
 *   bun scripts/kata/og-fetcher.kata.mts scripts/my-attempt.mts 4  # 4번 케이스만
 *
 * 계약 — 구현 파일은 아래 둘 중 하나의 형태로 `main`을 export한다.
 *
 *   방식 A (서비스 클래스 연습):
 *     export const main = (urls: ReadonlyArray<string>) => Effect<...>    // 내 서비스들 요구
 *     export const layer = Layer.mergeAll(MyScraper.layer, MyStore.layer) // 내 서비스 레이어
 *     (러너의 가짜 HttpClient / FileSystem / Path는 main에서도 그대로 쓸 수 있다)
 *
 *   방식 B (단일 Effect 연습):
 *     export const main = (urls: ReadonlyArray<string>) =>
 *       Effect<void, ..., HttpClient.HttpClient | FileSystem.FileSystem | Path.Path>
 *
 * 러너는 HttpClient / FileSystem / Path를 가짜로 갈아끼우므로,
 * 구현은 반드시 이 서비스들을 통해 네트워크·파일에 접근해야 한다.
 * (직접 fetch()나 node:fs를 쓰면 가짜가 개입하지 못해 채점이 무효가 된다)
 *
 * 명세 (scripts/og-fetcher.mts 참고):
 *   - 사이트: teum-archive.pages.dev, cheotmadi.app, ssobbs13.pp.ua
 *   - OG 태그 파싱 → src/data/portfolios.json 에 탭 들여쓰기로 저장
 *   - 성공분은 이전 데이터를 덮어쓰고, 실패분은 이전 값을 유지
 *   - 저장 순서: 이전 파일 순서 유지, 새 URL은 인자(또는 SITES) 순서로 뒤에 추가.
 *     SITES 밖 엔트리도 지우지 않는다 (인자로 추가 사이트를 스크랩할 수 있으므로)
 *   - 인자는 전체 URL 목록: 있으면 검증 없이 그것들만 스크랩하고, 없으면 SITES 전체
 *   - 인자 검증은 없다. 알 수 없는 URL도 스크랩을 시도하고,
 *     실패하면 PartialScrapeError.urls에 전체 URL로 담긴다 (재시도 명령에 그대로 복사 가능)
 *   - 중복 URL 인자는 제거 없이 각각 스크랩한다 (저장은 어차피 멱등)
 *   - 이전 파일이 없으면(NotFound) 빈 목록으로 시작한다.
 *     그 외 읽기 실패(fs 오류, 깨진 JSON, 스키마 불일치)는 그 에러로 실패하고 파일을 건드리지 않는다
 *   - 에러 tags: ScrapeError / StoreError / PartialScrapeError (+ 읽기 실패 시 PlatformError / SchemaError)
 */
import { Cause, Effect, FileSystem, Layer, Path, PlatformError } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

// ─── 스펙 데이터 ─────────────────────────────────────────────────

type Route = {
	readonly status: number;
	readonly body: string;
	/** 처음 N번은 500으로 응답 (재시도 검증용) */
	readonly failFirst?: number;
	/** 응답을 N밀리초 지연 (동시성/순서 검증용) */
	readonly delayMs?: number;
};
type PortfolioLike = {
	readonly url: string;
	readonly title: string | null;
	readonly description: string | null;
	readonly imageUrl: string | null;
};

const TEUM = "https://teum-archive.pages.dev";
const CHEOT = "https://cheotmadi.app";
const SSOBBS = "https://ssobbs13.pp.ua";
const SITES = [TEUM, CHEOT, SSOBBS];

const ogPage = (fields: {
	readonly title?: string;
	readonly description?: string;
	readonly image?: string;
}) => {
	const meta = (property: string, content: string) =>
		`<meta property="${property}" content="${content}" />`;
	return `<html><head>${fields.title ? meta("og:title", fields.title) : ""}${
		fields.description ? meta("og:description", fields.description) : ""
	}${fields.image ? meta("og:image", fields.image) : ""}</head></html>`;
};

const allOkRoutes = (
	overrides: Record<string, Route> = {},
): Record<string, Route> => ({
	[TEUM]: {
		status: 200,
		body: ogPage({
			title: "틈",
			description: "복원가의 드라이브",
			image: "/img/og.jpg",
		}),
	},
	[CHEOT]: {
		status: 200,
		body: ogPage({ title: "첫마디", image: "https://cdn.example/cheot.png" }),
	},
	[SSOBBS]: { status: 200, body: ogPage({}) },
	...overrides,
});

const json = (portfolios: ReadonlyArray<Partial<PortfolioLike>>) =>
	JSON.stringify(portfolios, null, "\t");

/** 아무 이전 데이터 없이 전체 스크랩에 성공했을 때의 기대 저장값 */
const freshThree: ReadonlyArray<PortfolioLike> = [
	{
		url: TEUM,
		title: "틈",
		description: "복원가의 드라이브",
		imageUrl: `${TEUM}/img/og.jpg`,
	},
	{
		url: CHEOT,
		title: "첫마디",
		description: null,
		imageUrl: "https://cdn.example/cheot.png",
	},
	{ url: SSOBBS, title: null, description: null, imageUrl: null },
];

type KataCase = {
	readonly name: string;
	/** 생략 시 전체 SITES 실행 */
	readonly urls?: ReadonlyArray<string>;
	readonly routes: Record<string, Route>;
	/** 실행 전 src/data/portfolios.json 의 내용 (생략 시 파일 없음) */
	readonly initialFile?: string;
	/** writeFileString을 반드시 실패하게 만든다 */
	readonly failWrite?: boolean;
	/** readFileString을 반드시 실패하게 만든다 (파일은 존재함) */
	readonly failRead?: boolean;
	/** 첫 요청이 담아야 할 헤더 (예: User-Agent) */
	readonly expectHeaders?: Readonly<Record<string, string>>;
	/** 총 HTTP 요청 횟수 (재시도 포함) */
	readonly expectRequests?: number;
	/** 실패를 기대한다 */
	readonly expectFailure?: {
		readonly tag: string;
		readonly urls?: ReadonlyArray<string>;
	};
	/** 실행 후 파일에 저장되어 있어야 할 데이터 */
	readonly expectStored?: ReadonlyArray<PortfolioLike>;
	/** 실행 후 파일 내용이 initialFile과 바이트 단위로 같아야 함 */
	readonly expectUnchanged?: boolean;
	/** 파일이 아예 생성되지 않아야 함 */
	readonly expectNoFile?: boolean;
};

const CASES: ReadonlyArray<KataCase> = [
	{
		name: "전체 스크랩 성공: SITES 순서 저장, 상대 og:image는 절대화, 태그 없는 필드는 null",
		routes: allOkRoutes(),
		expectStored: freshThree,
	},
	{
		name: "URL 1개만 지정: 지정한 사이트만 갱신, 나머지는 이전 데이터 보존",
		urls: [SSOBBS],
		routes: allOkRoutes({
			[SSOBBS]: {
				status: 200,
				body: ogPage({ title: "새 일기장", image: "/new.png" }),
			},
		}),
		initialFile: json([
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{ url: SSOBBS, title: "예전 일기장", description: null, imageUrl: null },
		]),
		expectStored: [
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{
				url: SSOBBS,
				title: "새 일기장",
				description: null,
				imageUrl: `${SSOBBS}/new.png`,
			},
		],
	},
	{
		name: "알 수 없는 URL 인자: 막지 않고 스크랩을 시도, 실패 URL만 PartialScrapeError",
		urls: ["https://nope.example"],
		routes: allOkRoutes(),
		expectFailure: {
			tag: "PartialScrapeError",
			urls: ["https://nope.example"],
		},
		expectStored: [],
	},
	{
		name: "일부 실패: PartialScrapeError에 실패 URL만 담기고, 실패 사이트는 이전 값 보존",
		routes: allOkRoutes({ [CHEOT]: { status: 500, body: "boom" } }),
		initialFile: json([
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{ url: SSOBBS, title: "예전 일기장", description: null, imageUrl: null },
		]),
		expectFailure: { tag: "PartialScrapeError", urls: [CHEOT] },
		expectStored: [
			{
				url: TEUM,
				title: "틈",
				description: "복원가의 드라이브",
				imageUrl: `${TEUM}/img/og.jpg`,
			},
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{ url: SSOBBS, title: null, description: null, imageUrl: null },
		],
	},
	{
		name: "전부 실패: 모든 URL이 PartialScrapeError에 담기고, 저장 파일은 빈 배열",
		routes: {
			[TEUM]: { status: 500, body: "boom" },
			[CHEOT]: { status: 500, body: "boom" },
			[SSOBBS]: { status: 500, body: "boom" },
		},
		expectFailure: { tag: "PartialScrapeError", urls: SITES },
		expectStored: [],
	},
	{
		name: "이전 데이터가 깨진 JSON: SchemaError로 실패하고 기존 파일은 그대로",
		routes: allOkRoutes(),
		initialFile: "{ 깨진 json",
		expectFailure: { tag: "SchemaError" },
		expectUnchanged: true,
	},
	{
		name: "병합: 성공분이 이전 값을 덮어쓰고, SITES 밖 엔트리는 순서 그대로 보존",
		routes: allOkRoutes(),
		initialFile: json([
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{
				url: "https://removed.example",
				title: "삭제된 사이트",
				description: null,
				imageUrl: null,
			},
		]),
		expectStored: [
			freshThree[0],
			{
				url: "https://removed.example",
				title: "삭제된 사이트",
				description: null,
				imageUrl: null,
			},
			freshThree[1],
			freshThree[2],
		],
	},
	{
		name: "저장 실패: StoreError로 실패하고 기존 파일은 그대로",
		routes: allOkRoutes(),
		failWrite: true,
		initialFile: json([
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{ url: SSOBBS, title: "예전 일기장", description: null, imageUrl: null },
		]),
		expectFailure: { tag: "StoreError" },
		expectStored: [
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{ url: SSOBBS, title: "예전 일기장", description: null, imageUrl: null },
		],
	},

	// ── 재시도 / 요청 상세 ──────────────────────────────────────
	{
		name: "일시 실패는 재시도로 구제된다: 2번 실패 후 3번째 시도에 성공",
		routes: allOkRoutes({
			[TEUM]: {
				status: 200,
				body: ogPage({
					title: "틈",
					description: "복원가의 드라이브",
					image: "/img/og.jpg",
				}),
				failFirst: 2,
			},
		}),
		expectStored: freshThree,
	},
	{
		name: "요청에 봇 식별 헤더(User-Agent, Accept)를 붙인다",
		routes: allOkRoutes(),
		expectHeaders: {
			"User-Agent": "ssobbs13.is-a.dev_bot",
			Accept: "text/html",
		},
		expectStored: freshThree,
	},

	// ── 파싱 엣지 ───────────────────────────────────────────────
	{
		name: "og:image가 여러 개면 첫 번째만 사용한다",
		urls: [TEUM],
		routes: {
			[TEUM]: {
				status: 200,
				body: `<html><head><meta property="og:title" content="두 장" /><meta property="og:image" content="/first.png" /><meta property="og:image" content="/second.png" /></head></html>`,
			},
		},
		expectStored: [
			{
				url: TEUM,
				title: "두 장",
				description: null,
				imageUrl: `${TEUM}/first.png`,
			},
		],
	},
	{
		name: "og:image가 빈 문자열이면 imageUrl은 null",
		urls: [SSOBBS],
		routes: {
			[SSOBBS]: {
				status: 200,
				body: `<html><head><meta property="og:title" content="제목만" /><meta property="og:image" content="" /></head></html>`,
			},
		},
		expectStored: [
			{ url: SSOBBS, title: "제목만", description: null, imageUrl: null },
		],
	},

	// ── 읽기 폴백의 나머지 경로 ──────────────────────────────────
	{
		name: "파일은 있는데 fs 읽기 오류: PlatformError로 실패하고 기존 파일은 그대로",
		routes: allOkRoutes(),
		failRead: true,
		initialFile: json([
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
		]),
		expectFailure: { tag: "PlatformError" },
		expectUnchanged: true,
	},
	{
		name: "이전 데이터가 JSON이지만 스키마 불일치(배열 아님): SchemaError로 실패하고 기존 파일은 그대로",
		routes: allOkRoutes(),
		initialFile: '{"url": "https://teum-archive.pages.dev"}',
		expectFailure: { tag: "SchemaError" },
		expectUnchanged: true,
	},

	// ── URL 인자 처리 ──────────────────────────────────────────
	{
		name: "알 수 없는 URL이 섞여도 막지 않는다: 알려진 것은 저장, 실패 URL만 에러에 담김",
		urls: [CHEOT, "https://nope.example"],
		routes: allOkRoutes(),
		expectFailure: {
			tag: "PartialScrapeError",
			urls: ["https://nope.example"],
		},
		// CHEOT 1회 + 알 수 없는 URL 재시도 3회 = 4회
		expectRequests: 4,
		expectStored: [
			{
				url: CHEOT,
				title: "첫마디",
				description: null,
				imageUrl: "https://cdn.example/cheot.png",
			},
		],
	},
	{
		name: "실패가 2개: PartialScrapeError에 둘 다 담기고, 성공분만 갱신",
		routes: allOkRoutes({
			[TEUM]: { status: 500, body: "boom" },
			[CHEOT]: { status: 500, body: "boom" },
		}),
		initialFile: json([
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{ url: SSOBBS, title: "예전 일기장", description: null, imageUrl: null },
		]),
		expectFailure: { tag: "PartialScrapeError", urls: [TEUM, CHEOT] },
		expectStored: [
			{ url: TEUM, title: "예전 틈", description: null, imageUrl: null },
			{ url: CHEOT, title: "예전 첫마디", description: null, imageUrl: null },
			{ url: SSOBBS, title: null, description: null, imageUrl: null },
		],
	},
	{
		name: "완료 순서와 무관하게 인자(SITES) 순서로 저장 (TEUM만 느리게 응답)",
		routes: allOkRoutes({
			[TEUM]: {
				status: 200,
				body: ogPage({
					title: "틈",
					description: "복원가의 드라이브",
					image: "/img/og.jpg",
				}),
				delayMs: 300,
			},
		}),
		expectStored: freshThree,
	},
	{
		name: "중복 URL 인자: 제거 없이 각각 스크랩하지만 저장은 멱등",
		urls: [CHEOT, CHEOT],
		routes: allOkRoutes(),
		expectRequests: 2,
		expectStored: [
			{
				url: CHEOT,
				title: "첫마디",
				description: null,
				imageUrl: "https://cdn.example/cheot.png",
			},
		],
	},
];

// ─── 가짜 환경 ───────────────────────────────────────────────────

const fsError = (
	method: string,
	target: string,
	tag: PlatformError.SystemErrorTag = "Unknown",
) =>
	PlatformError.systemError({
		_tag: tag,
		module: "fs",
		method,
		pathOrDescriptor: target,
		cause: new Error("kata 가짜 파일시스템 오류"),
	});

const memFsLayer = (
	files: Map<string, string>,
	options: { failWrite?: boolean; failRead?: boolean } = {},
) =>
	FileSystem.layerNoop({
		exists: (target) => Effect.succeed(files.has(target)),
		readFileString: (target) => {
			if (options.failRead) {
				return Effect.fail(fsError("readFileString", target));
			}
			const content = files.get(target);
			return content !== undefined
				? Effect.succeed(content)
				: Effect.fail(fsError("readFileString", target, "NotFound"));
		},
		writeFileString: (target, content) =>
			options.failWrite
				? Effect.fail(fsError("writeFileString", target))
				: Effect.sync(() => {
						files.set(target, content);
					}),
		makeDirectory: () => Effect.void,
	});

const httpClientLayer = (
	routes: Record<string, Route>,
	captured?: Array<{ url: string; headers: Record<string, string> }>,
) => {
	// URL별 시도 횟수 (failFirst 검증용, 재시도마다 증가)
	const attempts = new Map<string, number>();
	return Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) => {
			const url = request.url;
			const route = routes[url] ?? { status: 500, body: "server error" };
			const count = attempts.get(url) ?? 0;
			attempts.set(url, count + 1);
			captured?.push({
				url,
				headers: Object.fromEntries(Object.entries(request.headers)),
			});
			const failing = route.failFirst !== undefined && count < route.failFirst;
			const respond = Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					new Response(
						failing ? "transient error" : route.body,
						// Response body는 1회 소비되므로 재시도마다 새로 만든다
						{ status: failing ? 500 : route.status },
					),
				),
			);
			return route.delayMs
				? Effect.andThen(Effect.sleep(`${route.delayMs} millis`), respond)
				: respond;
		}),
	);
};

// ─── 채점 ────────────────────────────────────────────────────────

const deepEqual = (a: unknown, b: unknown): boolean => {
	if (a === b) return true;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
	}
	if (
		typeof a === "object" &&
		a !== null &&
		typeof b === "object" &&
		b !== null
	) {
		const keysA = Object.keys(a),
			keysB = Object.keys(b);
		return (
			keysA.length === keysB.length &&
			keysA.every((k) => deepEqual((a as never)[k], (b as never)[k]))
		);
	}
	return false;
};

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
	JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

type CaseResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly reasons: ReadonlyArray<string> };

const runCase = async (
	caseData: KataCase,
	mod: Record<string, unknown>,
): Promise<CaseResult> => {
	const files = new Map<string, string>();
	if (caseData.initialFile !== undefined) {
		files.set(
			fileURLToPath(new URL("../../src/data/portfolios.json", import.meta.url)),
			caseData.initialFile,
		);
	}
	const captured: Array<{ url: string; headers: Record<string, string> }> = [];

	const deps = Layer.mergeAll(
		memFsLayer(files, {
			failWrite: caseData.failWrite,
			failRead: caseData.failRead,
		}),
		Path.layer,
		httpClientLayer(caseData.routes, captured),
	);

	const rawLayer: unknown = mod.layer;
	// 동적 임포트라 타입 정보가 없다. ROut은 반공변성이라 never로 좁혀도 안전하다.
	type KataLayer = Layer.Layer<unknown, unknown, never>;
	const ownLayer: KataLayer | undefined =
		rawLayer === undefined
			? undefined
			: Array.isArray(rawLayer)
				? (Layer.mergeAll(
						...(rawLayer as [KataLayer, ...Array<KataLayer>]),
					) as KataLayer)
				: (rawLayer as KataLayer);

	const program = (
		mod.main as (
			urls?: ReadonlyArray<string>,
		) => Effect.Effect<unknown, unknown, never>
	)(caseData.urls ?? []).pipe(
		Effect.timeout("20 seconds"),
		// provideMerge: 내 레이어 출력 + 가짜 deps를 함께 노출 (main이 FileSystem 등을 직접 요구해도 OK)
		ownLayer
			? Effect.provide(ownLayer.pipe(Layer.provideMerge(deps)))
			: Effect.provide(deps),
	);

	const exit = await Effect.runPromiseExit(program);

	// 에러 검증
	if (caseData.expectFailure) {
		if (exit._tag !== "Failure") {
			return {
				ok: false,
				reasons: [`기대: 실패(${caseData.expectFailure.tag}) / 실제: 성공`],
			};
		}
		const failure = Cause.findErrorOption(exit.cause);
		const reasons: Array<string> = [];
		if (failure._tag === "None") {
			return {
				ok: false,
				reasons: [
					`기대: typed failure(${caseData.expectFailure.tag}) / 실제: defect 또는 interrupt`,
					Cause.pretty(exit.cause).split("\n").slice(0, 8).join("\n    "),
				],
			};
		}
		const error = failure.value as { _tag?: string; urls?: string[] };
		if (error._tag !== caseData.expectFailure.tag) {
			reasons.push(
				`기대 에러: ${caseData.expectFailure.tag} / 실제: ${error._tag ?? "(태그 없음)"}`,
			);
		}
		if (
			caseData.expectFailure.urls &&
			!sameSet(error.urls ?? [], caseData.expectFailure.urls)
		) {
			reasons.push(
				`기대 urls: [${caseData.expectFailure.urls.join(", ")}] / 실제: [${(error.urls ?? []).join(", ")}]`,
			);
		}
		if (reasons.length) return { ok: false, reasons };
	} else if (exit._tag === "Failure") {
		const failure = Cause.findErrorOption(exit.cause);
		const summary =
			failure._tag === "Some"
				? `${(failure.value as { _tag?: string })._tag ?? "?"} 에러`
				: "defect";
		return {
			ok: false,
			reasons: [
				`기대: 성공 / 실제: ${summary}`,
				Cause.pretty(exit.cause).split("\n").slice(0, 8).join("\n    "),
			],
		};
	}

	// 요청 헤더 / 요청 횟수 검증
	if (caseData.expectHeaders) {
		const first = captured[0];
		if (!first) {
			return {
				ok: false,
				reasons: ["요청이 캡처되지 않음 (HttpClient 서비스로 요청하는지 확인)"],
			};
		}
		const headerReasons: Array<string> = [];
		for (const [name, expected] of Object.entries(caseData.expectHeaders)) {
			const actual = Object.entries(first.headers).find(
				([key]) => key.toLowerCase() === name.toLowerCase(),
			)?.[1];
			if (actual !== expected) {
				headerReasons.push(
					`기대 헤더: ${name}: ${expected} / 실제: ${actual ?? "(없음)"}`,
				);
			}
		}
		if (headerReasons.length) return { ok: false, reasons: headerReasons };
	}
	if (
		caseData.expectRequests !== undefined &&
		captured.length !== caseData.expectRequests
	) {
		return {
			ok: false,
			reasons: [
				`기대 요청 수: ${caseData.expectRequests} / 실제: ${captured.length}`,
			],
		};
	}

	// 파일 검증
	const expectedFileCandidates = [...files.keys()].filter((k) =>
		k.endsWith("portfolios.json"),
	);
	if (caseData.expectNoFile) {
		if (expectedFileCandidates.length > 0) {
			return {
				ok: false,
				reasons: ["기대: 파일 미생성 / 실제: 파일이 저장됨"],
			};
		}
		return { ok: true };
	}
	if (caseData.expectUnchanged) {
		const contents = expectedFileCandidates.map((k) => files.get(k));
		if (contents.length !== 1 || contents[0] !== caseData.initialFile) {
			return {
				ok: false,
				reasons: ["기대: 기존 파일 그대로 / 실제: 파일이 바뀌었거나 새로 생김"],
			};
		}
	}
	if (caseData.expectStored !== undefined) {
		const key =
			expectedFileCandidates.find((k) =>
				k.endsWith("src/data/portfolios.json"),
			) ?? expectedFileCandidates[0];
		if (key === undefined) {
			return {
				ok: false,
				reasons: [
					"파일이 저장되지 않음 (FileSystem 서비스로 쓰고 있는지 확인)",
				],
			};
		}
		const actual = JSON.parse(files.get(key) ?? "null");
		const expected = JSON.parse(JSON.stringify(caseData.expectStored));
		if (!deepEqual(actual, expected)) {
			const pretty = (v: unknown) => JSON.stringify(v, null, 2);
			return {
				ok: false,
				reasons: [
					"저장된 데이터가 기대와 다름",
					`기대: ${pretty(expected)}`,
					`실제: ${pretty(actual)}`,
				],
			};
		}
	}

	return { ok: true };
};

// ─── 진입점 ──────────────────────────────────────────────────────

const targetArg =
	process.argv[2] ??
	fileURLToPath(new URL("../og-fetcher.mts", import.meta.url));
const onlyCase = process.argv[3] ? Number(process.argv[3]) : undefined;

const targetPath = path.resolve(targetArg);
let mod: Record<string, unknown> | undefined;
try {
	mod = await import(fileURLToPath(`file://${targetPath}`));
} catch (error) {
	console.error(`구현 파일을 불러올 수 없다: ${targetPath}`);
	console.error(error);
	process.exitCode = 1;
}

if (mod && typeof mod.main !== "function") {
	console.error(
		`계약 위반: ${path.relative(process.cwd(), targetPath)} 에 \`export const main\`이 없다.`,
	);
	console.error(
		"파일 상단 주석의 계약(방식 A 또는 B)을 참고해서 main을 export해 주세요.",
	);
	process.exitCode = 1;
}

if (mod && typeof mod.main === "function") {
	console.log(
		`🧪 og-fetcher kata — 대상: ${path.relative(process.cwd(), targetPath)}`,
	);
	console.log("");

	const results: Array<{
		ok: boolean;
		caseIndex: number;
		reasons: Array<string>;
		ms: number;
	}> = [];
	for (const [index, caseData] of CASES.entries()) {
		const number = index + 1;
		if (onlyCase !== undefined && number !== onlyCase) continue;

		const started = performance.now();
		let result: CaseResult;
		try {
			result = await runCase(caseData, mod);
		} catch (error) {
			result = { ok: false, reasons: [`채점기 오류: ${error}`] };
		}
		const ms = Math.round(performance.now() - started);
		results.push({
			ok: result.ok,
			caseIndex: number,
			reasons: result.ok ? [] : [...result.reasons],
			ms,
		});

		console.log(
			`  ${result.ok ? "✓" : "✗"} ${number}. ${caseData.name} (${ms}ms)`,
		);
		if (!result.ok) {
			for (const reason of result.reasons) {
				for (const line of reason.split("\n")) {
					console.log(`      ${line}`);
				}
			}
		}
	}

	const passed = results.filter((r) => r.ok).length;
	console.log("");
	if (passed === results.length && results.length > 0) {
		console.log(`결과 ${passed}/${results.length} 통과 🎉`);
	} else {
		console.log(
			`결과 ${passed}/${results.length} 통과 — ✗ 케이스를 다시 확인해보세요`,
		);
		process.exitCode = 1;
	}
}
