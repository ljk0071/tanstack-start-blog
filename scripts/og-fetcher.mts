import { fileURLToPath } from "node:url";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import {
	type Cause,
	Context,
	Effect,
	FileSystem,
	Layer,
	Schedule,
	Schema,
} from "effect";
import {
	FetchHttpClient,
	HttpClient,
	type HttpClientError,
	HttpClientRequest,
} from "effect/http";
import ogs from "open-graph-scraper-lite";

export const SITES = [
	"https://teum-archive.pages.dev",
	"https://cheotmadi.app",
	"https://ssobbs13.pp.ua",
];

// ── 타입: plain TS 모양, 검증만 Schema ──────────────────────────────────

const Portfolio = Schema.Struct({
	url: Schema.String,
	title: Schema.NullOr(Schema.String),
	description: Schema.NullOr(Schema.String),
	imageUrl: Schema.NullOr(Schema.String),
});
type Portfolio = typeof Portfolio.Type;

type OgResult = Awaited<ReturnType<typeof ogs>>["result"];

// ── 에러: 호출부에서 분기할 의미 있는 것만 타입 채널에 남긴다 ────────────

export class ScrapeError extends Schema.TaggedError<ScrapeError>()(
	"ScrapeError",
	{
		url: Schema.String,
		cause: Schema.Defect(),
	},
) {
	override get message() {
		const reason =
			this.cause instanceof Error ? this.cause.message : this.cause;
		return `${this.url} 스크랩 실패: ${reason}`;
	}
}

export class PartialScrapeError extends Schema.TaggedError<PartialScrapeError>()(
	"PartialScrapeError",
	{ urls: Schema.Array(Schema.String) },
) {
	override get message() {
		return `${this.urls.length}개 실패. 재시도: bun run scrape ${this.urls.join(" ")}`;
	}
}

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
	cause: Schema.Defect(),
}) {}

// ── plain TS: 순수 로직 (Effect로 감싸도 이득이 없는 부분) ──────────────

const toPortfolio = (
	url: string,
	finalUrl: string,
	result: OgResult,
): Portfolio => {
	const imageUrl = result.ogImage?.[0]?.url;
	return {
		url,
		title: result.ogTitle ?? null,
		description: result.ogDescription ?? null,
		imageUrl: imageUrl ? new URL(imageUrl, finalUrl).href : null,
	};
};

const dir = fileURLToPath(new URL("../src/data/", import.meta.url));
const file = `${dir}portfolios.json`;
const Json = Schema.fromJsonString(Schema.Array(Portfolio), { space: "\t" });

// ── Effect: 합성·에러 채널이 이기는 부분 ───────────────────────────────

/** 재시도·타임아웃·상태 필터가 선언형 파이프로 합성된 클라이언트. 구현(HttpClient)은 호출부에서 주입. */
export class OgClient extends Context.Service<
	OgClient,
	// transformResponse(timeout)이 에러 채널에 TimeoutError를 더한다
	HttpClient.HttpClient.With<
		HttpClientError.HttpClientError | Cause.TimeoutError
	>
>()("og/OgClient") {
	static readonly layer = Layer.effect(
		OgClient,
		Effect.map(HttpClient.HttpClient, (client) =>
			client.pipe(
				HttpClient.mapRequest(
					HttpClientRequest.setHeaders({
						"User-Agent": "ssobbs13.is-a.dev_bot",
						Accept: "text/html",
					}),
				),
				HttpClient.filterStatusOk,
				HttpClient.transformResponse(Effect.timeout("5 seconds")),
				HttpClient.retryTransient({
					schedule: Schedule.exponential("500 millis"),
					times: 2,
				}),
			),
		),
	);
}

/** kata 계약(방식 A): main이 요구하는 내 서비스 레이어 */
export const layer = OgClient.layer;

export const scrape = Effect.fn("og.scrape")(
	function* (url: string) {
		const client = yield* OgClient;
		const response = yield* client.get(url);
		const html = yield* response.text;
		const { result } = yield* Effect.tryPromise(() => ogs({ html }));
		return toPortfolio(url, response.url || url, result);
	},
	// 어느 단계에서 실패했든 이 한 경계에서 ScrapeError로 정규화
	(effect, url) =>
		Effect.mapError(effect, (cause) => new ScrapeError({ url, cause })),
);

const read = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	return yield* Schema.decodeEffect(Json)(yield* fs.readFileString(file));
}).pipe(
	// 첫 실행(파일 없음)만 정상 → 빈 목록
	Effect.catchReason("PlatformError", "NotFound", () =>
		Effect.succeed<ReadonlyArray<Portfolio>>([]),
	),
	// 그 외(권한, 일시적 읽기 실패, 깨진 JSON)는 실패로 통과
	// → main이 실패하고 write가 안 일어나므로 기존 파일 보존
	Effect.tapError((error) =>
		Effect.logWarning(`${file} 읽기 실패: ${error.message}`),
	),
);

const write = Effect.fn("og.write")(
	function* (portfolios: ReadonlyArray<Portfolio>) {
		const fs = yield* FileSystem.FileSystem;
		yield* fs.makeDirectory(dir, { recursive: true });
		yield* fs.writeFileString(
			file,
			`${yield* Schema.encodeEffect(Json)(portfolios)}\n`,
		);
	},
	// 어느 단계에서 실패했든 저장 경계에서 StoreError로 정규화
	Effect.mapError((cause) => new StoreError({ cause })),
);

export const main = Effect.fn("og.main")(function* (
	urls: ReadonlyArray<string> = process.argv.slice(2),
) {
	const targetUrls = urls.length ? urls : SITES;
	const [succeeded, failed] = yield* Effect.partition(
		targetUrls,
		(url) =>
			scrape(url).pipe(
				Effect.tapError((error) => Effect.logError(error.message)),
				Effect.mapError(() => url),
			),
		{ concurrency: "unbounded" },
	);

	const byUrl = new Map(
		[...(yield* read), ...succeeded].map((p) => [p.url, p]),
	);
	yield* write([...byUrl.values()]);

	if (failed.length) return yield* new PartialScrapeError({ urls: failed });
}, Effect.timeout("30 seconds"));

if (import.meta.main) {
	main().pipe(
		Effect.provide(
			Layer.mergeAll(
				OgClient.layer.pipe(Layer.provide(FetchHttpClient.layer)),
				BunServices.layer,
			),
		),
		BunRuntime.runMain,
	);
}
