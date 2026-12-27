import { afterEach, describe, expect, it } from "bun:test";
import { type BuildHost, fetchBuild, forkReleasesRepo, OMP_BUILD } from "@oh-my-pi/pi-coding-agent/cli/build-service";

const host: BuildHost = { target: "macos-arm64", asset: "darwin-arm64", windows: false };
const repo = "owner/fork";
const version = "19.8.15";
const fileName = "omp-darwin-arm64";
const binary = "fork binary bytes";
const sha256 = Bun.SHA256.hash(binary, "hex");
const releaseBase = `https://github.com/${repo}/releases/download/omp-v${version}`;
const apiBase = `https://api.github.com/repos/${repo}/releases`;

function release(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		tag_name: `omp-v${version}`,
		draft: false,
		prerelease: false,
		assets: [
			{ name: fileName, size: binary.length, browser_download_url: `${releaseBase}/${fileName}` },
			{ name: "SHA256SUMS.txt", size: 77, browser_download_url: `${releaseBase}/SHA256SUMS.txt` },
		],
		...overrides,
	};
}

interface GithubOptions {
	sums?: string;
	status?: number;
	requests?: string[];
}

function github(body: unknown, options: GithubOptions = {}): (input: string | URL | Request) => Promise<Response> {
	return async input => {
		const url = String(input);
		options.requests?.push(url);
		if (url === `${apiBase}/latest` || url.startsWith(`${apiBase}/tags/`)) {
			if (body === undefined) return new Response("not found", { status: options.status ?? 404 });
			return Response.json(body, { status: options.status ?? 200 });
		}
		if (url === `${releaseBase}/SHA256SUMS.txt`) {
			return new Response(options.sums ?? `${sha256}  ${fileName}\n`);
		}
		return new Response("not found", { status: 404 });
	};
}

describe("fork release source", () => {
	const previousRepo = process.env.OMP_FORK_RELEASES;
	const previousUrl = process.env.PI_BUILD_URL;

	afterEach(() => {
		if (previousRepo === undefined) delete process.env.OMP_FORK_RELEASES;
		else process.env.OMP_FORK_RELEASES = previousRepo;
		if (previousUrl === undefined) delete process.env.PI_BUILD_URL;
		else process.env.PI_BUILD_URL = previousUrl;
	});

	it("reads owner/name from OMP_FORK_RELEASES and ignores malformed values", () => {
		delete process.env.OMP_FORK_RELEASES;
		expect(forkReleasesRepo()).toBeUndefined();
		process.env.OMP_FORK_RELEASES = "not a repo";
		expect(forkReleasesRepo()).toBeUndefined();
		process.env.OMP_FORK_RELEASES = " owner/fork ";
		expect(forkReleasesRepo()).toBe("owner/fork");
	});

	it("answers the newest fork release with its asset size, SHA-256 and download URL", async () => {
		process.env.OMP_FORK_RELEASES = repo;
		const requests: string[] = [];

		const build = await fetchBuild({ channel: "stable" }, { host, fetchImpl: github(release(), { requests }) });

		expect(build).toEqual({
			version,
			file: { name: fileName, size: binary.length, sha256 },
			download: `${releaseBase}/${fileName}`,
		});
		expect(requests).toEqual([`${apiBase}/latest`, `${releaseBase}/SHA256SUMS.txt`]);
	});

	it("asks for one exact release tag and rejects a different version", async () => {
		process.env.OMP_FORK_RELEASES = repo;
		const requests: string[] = [];

		await fetchBuild({ version }, { host, fetchImpl: github(release(), { requests }) });
		expect(requests[0]).toBe(`${apiBase}/tags/omp-v${version}`);

		await expect(
			fetchBuild(
				{ version: "19.8.16" },
				{
					host,
					fetchImpl: github(release({ tag_name: "omp-v19.8.15" })),
				},
			),
		).rejects.toThrow("is version 19.8.15, not the requested 19.8.16");
	});

	it("refuses the canary channel because fork releases publish stable only", async () => {
		process.env.OMP_FORK_RELEASES = repo;

		await expect(fetchBuild({ channel: "canary" }, { host, fetchImpl: github(release()) })).rejects.toThrow(
			"Fork builds publish only the stable channel",
		);
	});

	it("leaves non-omp products on the build service even when a fork repository is set", async () => {
		process.env.OMP_FORK_RELEASES = repo;
		const requests: string[] = [];

		await expect(
			fetchBuild(
				{ channel: "stable" },
				{
					product: { ...OMP_BUILD, id: "abkit" },
					host,
					fetchImpl: async input => {
						requests.push(String(input));
						return Response.json({ error: "no_build" }, { status: 404 });
					},
				},
			),
		).rejects.toThrow("No abkit stable build");
		expect(requests[0]?.startsWith("https://build.stencil.so/api/products/abkit/latest/macos-arm64")).toBe(true);
	});

	it.each<[string, unknown, GithubOptions | undefined, string]>([
		["no release", undefined, { status: 404 }, "No fork release is published on owner/fork yet"],
		["an upstream-style tag", release({ tag_name: "v19.8.15" }), undefined, "is not omp-v<version>"],
		["a prerelease", release({ prerelease: true }), undefined, "is not a published stable release"],
		["no binary asset", release({ assets: [] }), undefined, `has no ${fileName} asset`],
		[
			"no checksum asset",
			release({ assets: [{ name: fileName, size: 1, browser_download_url: `${releaseBase}/${fileName}` }] }),
			undefined,
			"has no SHA256SUMS.txt asset",
		],
		["no checksum entry", release(), { sums: `${sha256}  omp-darwin-x64\n` }, `lists no ${fileName}`],
		[
			"an insecure download URL",
			release({
				assets: [
					{ name: fileName, size: binary.length, browser_download_url: `http://example.test/${fileName}` },
					{ name: "SHA256SUMS.txt", size: 77, browser_download_url: `${releaseBase}/SHA256SUMS.txt` },
				],
			}),
			undefined,
			"no HTTPS download",
		],
		[
			"an invalid asset size",
			release({
				assets: [
					{ name: fileName, size: 0, browser_download_url: `${releaseBase}/${fileName}` },
					{ name: "SHA256SUMS.txt", size: 77, browser_download_url: `${releaseBase}/SHA256SUMS.txt` },
				],
			}),
			undefined,
			"has an invalid size",
		],
	])("refuses %s", async (_case, body, options, message) => {
		process.env.OMP_FORK_RELEASES = repo;

		await expect(fetchBuild({ channel: "stable" }, { host, fetchImpl: github(body, options) })).rejects.toThrow(
			message,
		);
	});
});
