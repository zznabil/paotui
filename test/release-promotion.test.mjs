import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { NATIVE_TARBALL } from "../server/platform.mjs";
import {
	checkArchivePair, checkCandidateIdentity, checkRetainedReleaseFiles, checkValidationJobs,
	publishStagedRelease, readPromotionRequest, stageReleaseFiles,
} from "../.github/scripts/stage-release-candidate.mjs";

const sourceSha = "0123456789abcdef".repeat(2) + "01234567";
const digest = "abcdef0123456789".repeat(4);
const otherSha = "f".repeat(40);
const releaseCli = fileURLToPath(new URL("../.github/scripts/stage-release-candidate.mjs", import.meta.url));
const env = {
	GITHUB_EVENT_NAME: "repository_dispatch",
	GITHUB_SHA: sourceSha,
	GITHUB_REF: "refs/heads/main",
	GITHUB_REPOSITORY: "owner/paotui",
	GITHUB_REPOSITORY_ID: "415",
	RELEASE_DEFAULT_BRANCH: "main",
	RELEASE_SOURCE_SHA: sourceSha,
	RELEASE_RUN_ID: "602",
	RELEASE_ARTIFACT_ID: "991",
	RELEASE_ARTIFACT_DIGEST: `sha256:${digest}`,
};

function validationEvidence() {
	const request = readPromotionRequest(env);
	const run = {
		id: 602, path: ".github/workflows/release.yml", event: "workflow_dispatch", status: "completed", conclusion: "success",
		head_sha: sourceSha, head_branch: "main", run_attempt: 2, repository: { id: 415 }, head_repository: { id: 415 },
	};
	const artifact = {
		id: 991, expired: false, name: "paotui-release-2", digest: `sha256:${digest}`,
		workflow_run: { id: 602, repository_id: 415, head_repository_id: 415, head_sha: sourceSha, head_branch: "main" },
	};
	return { request, run, artifact };
}

const workflows = ["release.yml", "publish-release.yml"].map(file =>
	parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8")));
const publishEvent = {
	event_name: "repository_dispatch", ref: env.GITHUB_REF, sha: sourceSha,
	event: { action: "publish-release", repository: { default_branch: "main" }, client_payload: { source_sha: sourceSha } },
};

function evaluate(expression, github) {
	return runInNewContext(expression.trim().replace(/^\$\{\{|\}\}$/g, ""), {
		github, toJSON: JSON.stringify, format: (template, value) => template.replace("{0}", value),
	}, { timeout: 500 });
}

function scheduledJobs(github) {
	return workflows.flatMap(workflow => {
		if (!Object.hasOwn(workflow.on, github.event_name)) return [];
		const trigger = workflow.on[github.event_name];
		if (trigger?.types && !trigger.types.includes(github.event.action)) return [];
		return Object.values(workflow.jobs).filter(job => !job.if || evaluate(job.if, github))
			.map(job => ({ job, writesContents: (job.permissions ?? workflow.permissions)?.contents === "write" }));
	});
}

test("only approval of the default-branch SHA schedules a job with publication authority", () => {
	const [approved] = scheduledJobs(publishEvent).filter(entry => entry.writesContents);
	assert.ok(approved, "the approved dispatch must be able to publish");
	const checkout = approved.job.steps.find(step => step.uses?.startsWith("actions/checkout@"));
	assert.equal(evaluate(checkout.with.ref, publishEvent), sourceSha);
	const rejected = [
		["non-default branch", { ...publishEvent, ref: "refs/heads/topic" }],
		["tag ref", { ...publishEvent, ref: "refs/tags/v0.15.0" }],
		["unapproved SHA", { ...publishEvent, sha: otherSha }],
		["missing approval", { ...publishEvent, event: { ...publishEvent.event, client_payload: {} } }],
		["non-string approval", { ...publishEvent, sha: "1".repeat(40),
			event: { ...publishEvent.event, client_payload: { source_sha: Number("1".repeat(40)) } } }],
		["unrelated repository dispatch", { ...publishEvent, event: { ...publishEvent.event, action: "other" } }],
		["pull request", { ...publishEvent, event_name: "pull_request" }],
		["tag push", { ...publishEvent, event_name: "push", ref: "refs/tags/v0.15.0" }],
	];
	for (const [reason, event] of rejected)
		assert.equal(scheduledJobs(event).some(entry => entry.writesContents), false, reason);
	const validation = scheduledJobs({ ...publishEvent, event_name: "workflow_dispatch" });
	assert.ok(validation.some(({ job }) => job.name === "Build and validate release archives"));
	assert.equal(validation.some(entry => entry.writesContents), false);
});

test("a different commit, run, or unretained outcome cannot authorise publication", () => {
	const { request, run, artifact } = validationEvidence();
	checkCandidateIdentity(request, run, artifact);
	assert.throws(() => readPromotionRequest({ ...env, GITHUB_SHA: otherSha }), /approved source SHA must match/);
	assert.throws(() => readPromotionRequest({ ...env, GITHUB_REF: "refs/heads/another-branch" }), /default branch/);
	for (const other of [{ head_sha: "f".repeat(40) }, { id: 603 }, { conclusion: "failure" }, { event: "pull_request" },
		{ path: ".github/workflows/ci.yml" }, { head_repository: { id: 416 } }]) {
		assert.throws(() => checkCandidateIdentity(request, { ...run, ...other }, artifact), /not a successful Release dispatch/);
	}
});

test("the artefact must be the approved immutable asset of the successful validation attempt", () => {
	const { request, run, artifact } = validationEvidence();
	for (const other of [{ id: 992 }, { name: "paotui-native-x64" }, { name: "paotui-release-1" }, { expired: true },
		{ digest: `sha256:${"f".repeat(64)}` }, { workflow_run: { ...artifact.workflow_run, id: 603 } },
		{ workflow_run: { ...artifact.workflow_run, head_sha: "f".repeat(40) } }]) {
		assert.throws(() => checkCandidateIdentity(request, run, { ...artifact, ...other }), /does not match the approved validation attempt/);
	}
});

test("a green run without validation and retention does not authorise publication", () => {
	const { request } = validationEvidence();
	const job = (name, conclusion, steps) => ({ name, status: "completed", conclusion, steps, head_sha: sourceSha, run_id: 602 });
	const validated = { name: "Validate the plugin in both release archives", conclusion: "success" };
	const checked = { name: "Check the retained release files", conclusion: "success" };
	const retained = { name: "Retain validated release files", conclusion: "success" };
	const native = job("native / Native Windows x64", "success");
	const archives = job("Build and validate release archives", "success", [validated, checked, retained]);
	checkValidationJobs(request, { jobs: [native, archives] });
	for (const jobs of [[native, { ...archives, steps: [validated, checked] }],
		[native, { ...archives, steps: [validated, retained] }],
		[native, { ...archives, steps: [validated, { ...checked, conclusion: "skipped" }, retained] }],
		[native, archives, job("Publish release", "success")], [archives]]) {
		assert.throws(() => checkValidationJobs(request, { jobs }), /without publishing/);
	}
});

test("the publisher refuses a manual validation, pull request or tag even when all approval data matches", () => {
	const root = mkdtempSync(path.join(tmpdir(), "paotui-release-no-publish-"));
	try {
		const directory = path.join(root, "not-staged");
		for (const other of [{ GITHUB_EVENT_NAME: "workflow_dispatch" }, { GITHUB_EVENT_NAME: "pull_request" },
			{ GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/v0.15.0" }]) {
			const result = spawnSync(process.execPath, [releaseCli, "publish", directory], {
				cwd: root, env: { ...process.env, ...env, ...other, GH_TOKEN: "not-a-credential", GH_CONFIG_DIR: root }, encoding: "utf8",
			});
			assert.equal(result.status, 1, result.stderr);
			assert.match(result.stderr, /Publication requires the default-branch Publish release dispatch/);
			assert.equal(existsSync(directory), false);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const windows = process.platform === "win32";
const tar = (...args) => execFileSync(path.join(process.env.SystemRoot || process.env.windir, "System32", "tar.exe"), args, { windowsHide: true });
const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const version = "1.2.3";
const tarName = `paotui-${version}.tar.gz`, zipName = `paotui-${version}.zip`;
const archives = [tarName, zipName, NATIVE_TARBALL];
const payload = [...archives, "SHA256SUMS", "notes.md"];

function makeAssets(root) {
	const source = path.join(root, "source"), dist = path.join(root, "assets");
	mkdirSync(path.join(source, "paotui", "server"), { recursive: true });
	mkdirSync(dist);
	const runtime = path.join(source, "paotui", "server", "index.mjs");
	writeFileSync(runtime, "export const value = 1;\n");
	tar("-acf", path.join(dist, zipName), "-C", source, "paotui");
	tar("-czf", path.join(dist, tarName), "-C", source, "paotui");
	tar("-czf", path.join(dist, NATIVE_TARBALL), "-C", source, "paotui");
	writeFileSync(path.join(dist, "SHA256SUMS"), archives.map(name => `${sha(path.join(dist, name))}  ${name}\n`).join(""));
	writeFileSync(path.join(dist, "notes.md"), "Release notes.\n");
	return { source, runtime, dist };
}

test("validation refuses extra, missing and non-file entries before retention", { skip: !windows }, () => {
	const root = mkdtempSync(path.join(tmpdir(), "paotui-release-retention-"));
	try {
		const { dist } = makeAssets(root);
		const verify = () => spawnSync(process.execPath, [releaseCli, "check-retained", dist, version], { encoding: "utf8" });
		const valid = verify();
		assert.equal(valid.status, 0, valid.stderr);
		const extra = path.join(dist, ".unexpected");
		writeFileSync(extra, "Extra file for the validation boundary.\n");
		const withExtra = verify();
		assert.equal(withExtra.status, 1, withExtra.stderr);
		assert.match(withExtra.stderr, /must contain exactly the release archives/);
		rmSync(extra);
		const notes = path.join(dist, "notes.md");
		rmSync(notes);
		const withoutNotes = verify();
		assert.equal(withoutNotes.status, 1, withoutNotes.stderr);
		assert.match(withoutNotes.stderr, /must contain exactly the release archives/);
		mkdirSync(notes);
		assert.throws(() => checkRetainedReleaseFiles(dist, version), /Expected a regular release file: notes.md/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function releaseApi({ lookup, beforePublish, existingTag, existing = [] } = {}) {
	const repo = "repos/owner/paotui", releases = `${repo}/releases`;
	const tag = `v${version}`, ref = `refs/tags/${tag}`;
	const release = `${releases}/723`, upload = `https://uploads.github.com/${release}/assets`;
	const state = { branch: "main", tips: { main: sourceSha, stable: sourceSha }, tagged: existingTag, assets: new Map(), writes: [] };
	const api = (method, endpoint, ...args) => {
		if (method === "GET" && endpoint === `${releases}?per_page=100`) {
			lookup?.(state);
			return [existing];
		}
		if (method === "POST" && endpoint === "graphql") {
			assert.ok(args.includes(`tag=${ref}`));
			return { data: { repository: {
				defaultBranchRef: { name: state.branch, target: { oid: state.tips[state.branch] } },
				ref: state.tagged ? { target: { __typename: "Commit", oid: state.tagged } } : null,
			} } };
		}
		if (method === "POST" && endpoint === `${repo}/git/refs`) {
			assert.equal(state.tagged, undefined);
			assert.ok(args.includes(`ref=${ref}`));
			state.writes.push("tag");
			state.tagged = args.find(arg => arg.startsWith("sha=")).slice(4);
			return {};
		}
		if (method === "POST" && endpoint === releases) {
			assert.equal(state.tagged, sourceSha);
			assert.ok(args.includes(`tag_name=${tag}`));
			assert.ok(args.includes(`target_commitish=${sourceSha}`));
			assert.ok(args.includes("draft=true"));
			const body = readFileSync(args.find(arg => arg.startsWith("body=@")).slice(6), "utf8");
			state.writes.push("draft");
			state.draft = { id: 723, tag_name: tag, draft: true, body, upload_url: `${upload}{?name,label}` };
			return state.draft;
		}
		if (method === "POST" && endpoint.startsWith(`${upload}?name=`)) {
			assert.equal(state.draft.draft, true);
			const file = args[args.indexOf("--input") + 1];
			const name = new URL(endpoint).searchParams.get("name");
			state.assets.set(name, readFileSync(file));
			return {};
		}
		if (method === "GET" && endpoint === release) {
			beforePublish?.(state);
			return { ...state.draft, assets: Array.from(state.assets, ([name, bytes]) => ({
				name, state: "uploaded", digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
			})) };
		}
		if (method === "PATCH" && endpoint === release) {
			assert.ok(args.includes("draft=false"));
			state.writes.push("publish");
			return { ...state.draft, draft: false, html_url: `https://github.com/owner/paotui/releases/tag/${tag}` };
		}
		assert.fail(`Unexpected API request: ${method} ${endpoint}`);
	};
	return { api, state };
}

test("a default-branch name change refuses every mutation even when the old tip is unchanged", { skip: !windows }, async () => {
	const root = mkdtempSync(path.join(tmpdir(), "paotui-release-renamed-"));
	try {
		const { dist } = makeAssets(root);
		const { api, state } = releaseApi({ lookup: state => { state.branch = "stable"; } });
		await assert.rejects(publishStagedRelease(readPromotionRequest(env), dist, version, api), /repository default branch changed/);
		assert.deepEqual(state.writes, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a moved tip stops tag creation or final publication at the affected boundary", { skip: !windows }, async () => {
	const root = mkdtempSync(path.join(tmpdir(), "paotui-release-moved-"));
	try {
		const { dist } = makeAssets(root);
		const moveTip = state => { state.tips.main = otherSha; };
		for (const [change, writes] of [[{ lookup: moveTip }, []], [{ beforePublish: moveTip }, ["tag", "draft"]]]) {
			const { api, state } = releaseApi(change);
			await assert.rejects(publishStagedRelease(readPromotionRequest(env), dist, version, api), /tip no longer matches/);
			assert.deepEqual(state.writes, writes);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("publication binds the new draft and final tag to the staged release bytes", { skip: !windows }, async () => {
	const root = mkdtempSync(path.join(tmpdir(), "paotui-release-publish-"));
	try {
		const { dist } = makeAssets(root);
		const request = readPromotionRequest(env);
		for (const [existingTag, writes] of [[undefined, ["tag", "draft", "publish"]], [sourceSha, ["draft", "publish"]]]) {
			const { api, state } = releaseApi({ existingTag });
			assert.equal(await publishStagedRelease(request, dist, version, api), `https://github.com/owner/paotui/releases/tag/v${version}`);
			assert.equal(state.tagged, sourceSha);
			assert.deepEqual(state.writes, writes);
			assert.deepEqual(state.assets, new Map([...archives, "SHA256SUMS"].map(name => [name, readFileSync(path.join(dist, name))])));
		}
		for (const change of [
			{ existingTag: otherSha, expected: /tag does not name the approved commit/ },
			{ existing: [{ tag_name: `v${version}`, draft: true }], expected: /A release or draft already uses/ },
			{ beforePublish: state => { state.assets.set(zipName, Buffer.from("changed")); },
				expected: /draft does not match the approved release files/, writes: ["tag", "draft"] },
			{ beforePublish: state => { state.tagged = otherSha; }, expected: /tag does not name the approved commit/, writes: ["tag", "draft"] },
		]) {
			const { api, state } = releaseApi(change);
			await assert.rejects(publishStagedRelease(request, dist, version, api), change.expected);
			assert.deepEqual(state.writes, change.writes ?? []);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("promotion stages exact validated bytes and refuses a wrong digest, missing asset or changed native leaf", { skip: !windows }, async () => {
	const root = mkdtempSync(path.join(tmpdir(), "paotui-release-assets-"));
	try {
		const { dist } = makeAssets(root);
		const wrap = (name, members = payload) => {
			const file = path.join(root, `${name}.zip`);
			tar("-acf", file, "-C", dist, ...members);
			return file;
		};
		const retained = wrap("approved"), out = path.join(root, "staged");
		await stageReleaseFiles(retained, out, version, sha(retained));
		for (const name of payload) assert.deepEqual(readFileSync(path.join(out, name)), readFileSync(path.join(dist, name)), name);

		const notStaged = path.join(root, "not-staged");
		await assert.rejects(stageReleaseFiles(retained, notStaged, version, "f".repeat(64)), /artefact SHA256 does not match/);
		const missing = wrap("missing", payload.filter(name => name !== NATIVE_TARBALL));
		await assert.rejects(stageReleaseFiles(missing, notStaged, version, sha(missing)), /must contain exactly the release archives/);
		const stray = "extra.txt";
		writeFileSync(path.join(dist, stray), "Unexpected release file.\n");
		const extra = wrap("extra", [...payload, stray]);
		await assert.rejects(stageReleaseFiles(extra, notStaged, version, sha(extra)), /must contain exactly the release archives/);
		assert.equal(existsSync(notStaged), false);

		writeFileSync(path.join(dist, NATIVE_TARBALL), "changed after validation");
		const changed = wrap("changed");
		await assert.rejects(stageReleaseFiles(changed, notStaged, version, sha(changed)), /SHA256SUMS must contain the exact checksums/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("both release archives must deliver identical runtime contents", { skip: !windows }, async () => {
	const root = mkdtempSync(path.join(tmpdir(), "paotui-release-parity-"));
	try {
		const { source, runtime, dist } = makeAssets(root);
		const output = path.join(root, "unpacked");
		await checkArchivePair(dist, version, output);
		assert.deepEqual(readFileSync(path.join(output, "zip", "paotui", "server", "index.mjs")), readFileSync(runtime));

		writeFileSync(runtime, "export const value = 2;\n");
		tar("-czf", path.join(dist, tarName), "-C", source, "paotui");
		await assert.rejects(checkArchivePair(dist, version, path.join(root, "mismatch")), /differ at paotui\/server\/index\.mjs/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
