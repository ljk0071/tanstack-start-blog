import { createFileRoute, Link, Outlet } from "@tanstack/react-router";
import { Menu, Search } from "lucide-react";

export const Route = createFileRoute("/_layout")({
	component: LayoutComponent,
});

function LayoutComponent() {
	return (
		<>
			<a
				href="#main-content"
				className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:px-4 focus:py-2 focus:bg-neutral-900 focus:text-white"
			>
				본문으로 건너뛰기
			</a>
			<header className="flex justify-between py-2 px-5 border-b">
				<Link to="/">
					<span className="font-black font-serif fl-text-xl/2xl">이준규</span>
					<span className="font-mono font-normal fl-text-sm/base text-neutral-500">
						.is-a.dev
					</span>
				</Link>
				<div className="flex gap-6 items-center">
					<Search className="size-5" />
					<Menu className="size-5" />
				</div>
			</header>
			<main id="main-content" tabIndex={-1} className="flex-1">
				<Outlet />
			</main>
			<footer>푸터</footer>
		</>
	);
}
