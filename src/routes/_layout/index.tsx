import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
	Carousel,
	type CarouselApi,
	CarouselContent,
	CarouselItem,
} from "@/components/ui/carousel";

export const Route = createFileRoute("/_layout/")({ component: Home });

function Home() {
	return (
		<>
			<Introduce />
			<Portfolios />
			<Articles />
		</>
	);
}

function Introduce() {
	return (
		<div className="px-5 py-7 flex flex-col border-b">
			<span className="font-mono text-rust fl-text-xs/base">
				BACKEND ENGINEER
			</span>
			<div className="mt-4">
				<h1 className="font-serif font-black fl-text-3xl/5xl">
					<span className="text-kotlin">Kotlin</span>
					{", "}
					<span className="text-rust">Rust</span>를 씁니다.
				</h1>
				<p className="mt-2 text-neutral-500 fl-text-sm/lg">
					하지만 이곳은 <span className="text-typescript">TypeScript</span>로
					만들어봤어요.
				</p>
			</div>
			<p className="mt-4 text-neutral-600">
				<span className="block">풀었던 문제를 글로 남기고,</span>
				<span className="block">직접 만든 서비스를 보여주는 곳입니다.</span>
			</p>
		</div>
	);
}

function Portfolios() {
	const [api, setApi] = useState<CarouselApi>();
	const [current, setCurrent] = useState(0);
	const [count, setCount] = useState(0);

	useEffect(() => {
		if (!api) {
			return;
		}

		setCount(api.scrollSnapList().length);
		setCurrent(api.selectedScrollSnap() + 1);

		api.on("select", () => {
			setCurrent(api.selectedScrollSnap() + 1);
		});
	}, [api]);

	return (
		<div className="px-5 py-5">
			<div className="font-mono fl-text-xs/base flex justify-between">
				<span className="text-rust">PORTFOLIOS</span>
				<span>
					{current} / {count}
				</span>
			</div>
			<Carousel setApi={setApi}>
				<Carousel>
					<CarouselContent>
						<CarouselItem>..</CarouselItem>
						<CarouselItem>..</CarouselItem>
						<CarouselItem>..</CarouselItem>
					</CarouselContent>
				</Carousel>
			</Carousel>
		</div>
	);
}

function Articles() {
	return <div></div>;
}
