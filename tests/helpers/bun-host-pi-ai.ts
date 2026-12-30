/**
 * Bun 1.5.0 compatibility for the source SDK (OMP 18.10.3) used by the tests.
 *
 * OMP installs a Bun resolver that sends every package-root import of `@oh-my-pi/pi-ai`,
 * `@oh-my-pi/pi-coding-agent` and `@oh-my-pi/pi-tui` through its legacy compatibility shims. Under Bun 1.4.4
 * those shims are only used for extension source; under Bun 1.5.0 the resolver also catches OMP's own modules
 * under `node_modules/@oh-my-pi`, and each shim's own root import then resolves to itself. Host modules expect
 * the real package, so resolve their root imports directly. Extension imports are still rewritten by OMP's loader
 * before they run, and the shims' own imports reach the real packages.
 */
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const HOST_ROOT = `${resolve(import.meta.dir, "../../node_modules/@oh-my-pi")}${sep}`;
const ROOTS: Readonly<Record<string, string>> = {
	"@oh-my-pi/pi-ai": join(HOST_ROOT, "pi-ai/src/index.ts"),
	"@oh-my-pi/pi-coding-agent": join(HOST_ROOT, "pi-coding-agent/src/index.ts"),
	"@oh-my-pi/pi-tui": join(HOST_ROOT, "pi-tui/src/index.ts"),
};

if (Object.values(ROOTS).every((file) => existsSync(file))) {
	Bun.plugin({
		name: "optchat-host-package-roots",
		setup(build) {
			build.onResolve({ filter: /^@oh-my-pi\/(?:pi-ai|pi-coding-agent|pi-tui)$/ }, (args) => {
				if (args.namespace !== "file" || !args.importer.startsWith(HOST_ROOT)) return undefined;
				const target = ROOTS[args.path];
				return target === undefined ? undefined : { path: target };
			});
		},
	});
}
