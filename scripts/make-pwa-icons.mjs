import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const source = readFileSync(new URL("../build/icon-flat.svg", import.meta.url), "utf8");
const directory = new URL("../public/icons/", import.meta.url);
mkdirSync(directory, { recursive: true });

function render(name, size, inset = 0) {
	const icon = source.slice(source.indexOf("<svg"));
	const svg = inset ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
		<rect width="100" height="100" fill="#141414"/>
		<g transform="translate(${inset} ${inset}) scale(${1 - inset / 50})">${icon}</g>
	</svg>` : icon;
	const image = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render();
	writeFileSync(new URL(name, directory), image.asPng());
}

render("icon-192.png", 192);
render("icon-512.png", 512);
render("icon-512-maskable.png", 512, 10);
render("apple-touch-icon.png", 180, 8);
