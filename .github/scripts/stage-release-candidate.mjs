import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unsupportedHost } from "../../server/platform.mjs";
import { checkReleaseChecksums, releaseArchiveNames, sha256File } from "./check-release-checksums.mjs";

const releaseWorkflow = ".github/workflows/release.yml";
const positiveId = /^[1-9]\d*$/;
const fullSha = /^[0-9a-f]{40}$/;
const sha256 = /^[0-9a-f]{64}$/;
const exactId = (actual, expected) => Number.isSafeInteger(actual) && String(actual) === expected;

const checksums = "SHA256SUMS", notes = "notes.md";
const releaseAssets = version => [...releaseArchiveNames(version), checksums];
const publicationSourceQuery = `query($owner: String!, $name: String!, $tag: String!) {
	repository(owner: $owner, name: $name) {
		defaultBranchRef { name target { oid } }
		ref(qualifiedName: $tag) { target { __typename oid } }
	}
}`;

export function readPromotionRequest(env) {
	if (env.GITHUB_EVENT_NAME !== "repository_dispatch")
		throw new Error("Publication requires the default-branch Publish release dispatch. Run Release to validate without publishing.");
	const branch = env.RELEASE_DEFAULT_BRANCH;
	if (!branch || env.GITHUB_REF !== `refs/heads/${branch}`)
		throw new Error("Dispatch publication on the default branch.");
	const sourceSha = env.RELEASE_SOURCE_SHA?.toLowerCase();
	if (!fullSha.test(sourceSha) || sourceSha !== env.GITHUB_SHA)
		throw new Error("The approved source SHA must match the publication dispatch. Validate and approve the intended source.");

	const repo = env.GITHUB_REPOSITORY, repoId = env.GITHUB_REPOSITORY_ID;
	const runId = env.RELEASE_RUN_ID, artifactId = env.RELEASE_ARTIFACT_ID;
	const digest = env.RELEASE_ARTIFACT_DIGEST?.replace(/^sha256:/, "");
	if (!repo || !positiveId.test(repoId) || !positiveId.test(runId) || !positiveId.test(artifactId) || !sha256.test(digest))
		throw new Error("Supply the approved validation run ID, artefact ID and SHA256 from the Release summary.");
	return { repo, repoId, branch, sourceSha, runId, artifactId, digest };
}

export function checkCandidateIdentity(request, run, artifact) {
	if (!exactId(run.id, request.runId) || run.path !== releaseWorkflow || run.event !== "workflow_dispatch" ||
		run.status !== "completed" || run.conclusion !== "success" ||
		run.head_sha !== request.sourceSha || run.head_branch !== request.branch ||
		!exactId(run.repository?.id, request.repoId) || !exactId(run.head_repository?.id, request.repoId) ||
		!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1)
		throw new Error("The validation run is not a successful Release dispatch for the approved source SHA and branch.");

	const owner = artifact.workflow_run;
	if (!exactId(artifact.id, request.artifactId) || artifact.expired !== false ||
		artifact.name !== `paotui-release-${run.run_attempt}` || artifact.digest !== `sha256:${request.digest}` ||
		!exactId(owner?.id, request.runId) || !exactId(owner?.repository_id, request.repoId) ||
		!exactId(owner?.head_repository_id, request.repoId) || owner.head_sha !== request.sourceSha || owner.head_branch !== request.branch)
		throw new Error("The artefact does not match the approved validation attempt, source SHA and digest. Select the retained release artefact from that run.");
}

export function checkValidationJobs(request, { jobs }) {
	const job = name => jobs.find(entry => entry.name === name && exactId(entry.run_id, request.runId) &&
		entry.head_sha === request.sourceSha && entry.status === "completed");
	const validation = job("Build and validate release archives");
	if (job("native / Native Windows x64")?.conclusion !== "success" || validation?.conclusion !== "success" ||
		jobs.some(entry => entry.name === "Publish release") ||
		!["Validate the plugin in both release archives", "Check the retained release files", "Retain validated release files"].every(name =>
			validation.steps.some(step => step.name === name && step.conclusion === "success")))
		throw new Error("The selected run did not complete native, archive and retention checks without publishing. Select a successful validation-only run.");
}

function tar(...args) {
	const executable = path.join(process.env.SystemRoot || process.env.windir, "System32", "tar.exe");
	return execFileSync(executable, args, { encoding: "utf8", windowsHide: true });
}

function checkNames(actual, expected, message) {
	actual.sort();
	expected.sort();
	if (actual.length !== expected.length || actual.some((name, i) => name !== expected[i])) throw new Error(message);
}

function checkRetainedNames(actual, version) {
	const expected = [...releaseAssets(version), notes];
	checkNames(actual, expected, "The retained artefact must contain exactly the release archives, SHA256SUMS and notes.md.");
	return expected;
}

export function checkRetainedReleaseFiles(directory, version) {
	for (const file of checkRetainedNames(readdirSync(directory), version)) {
		if (!lstatSync(path.join(directory, file)).isFile()) throw new Error(`Expected a regular release file: ${file}.`);
	}
	if (!readFileSync(path.join(directory, notes), "utf8").trim()) throw new Error("The retained release notes are empty.");
}

export async function stageReleaseFiles(archive, directory, version, digest) {
	if (await sha256File(archive) !== digest)
		throw new Error("The downloaded artefact SHA256 does not match approval. Download the exact retained artefact again.");
	const entries = tar("-tf", archive).split(/\r?\n/);
	if (entries.at(-1) === "") entries.pop();
	checkRetainedNames(entries, version);

	mkdirSync(directory);
	tar("-xf", archive, "-C", directory);
	checkRetainedReleaseFiles(directory, version);
	await checkReleaseChecksums(version, directory);
}

async function compareTrees(left, right, relative = "paotui") {
	const names = readdirSync(left);
	const mismatch = file => `ZIP and tar archive contents differ at ${file}.`;
	checkNames(names, readdirSync(right), mismatch(relative));
	for (const name of names) {
		const a = path.join(left, name), b = path.join(right, name), file = `${relative}/${name}`;
		const leftStat = lstatSync(a), rightStat = lstatSync(b);
		if (leftStat.isDirectory() && rightStat.isDirectory()) {
			await compareTrees(a, b, file);
		} else if (!leftStat.isFile() || !rightStat.isFile() || leftStat.size !== rightStat.size ||
			(leftStat.size > 0 && await sha256File(a) !== await sha256File(b))) {
			throw new Error(mismatch(file));
		}
	}
}

export async function checkArchivePair(directory, version, output) {
	const [tarball, zip] = releaseArchiveNames(version);
	const zipDir = path.join(output, "zip"), tarDir = path.join(output, "tar");
	for (const [asset, unpacked] of [[zip, zipDir], [tarball, tarDir]]) {
		mkdirSync(unpacked, { recursive: true });
		tar("-xf", path.join(directory, asset), "-C", unpacked);
		checkNames(readdirSync(unpacked), ["paotui"], `${asset} must contain only the paotui directory.`);
		if (!lstatSync(path.join(unpacked, "paotui")).isDirectory()) throw new Error(`${asset} is missing the paotui directory.`);
	}
	await compareTrees(path.join(zipDir, "paotui"), path.join(tarDir, "paotui"));
}

function githubApi(method, endpoint, ...args) {
	return JSON.parse(execFileSync("gh", ["api", "--method", method, endpoint, ...args], { encoding: "utf8", windowsHide: true }));
}

function checkPublicationSource(request, ref, api, allowMissingTag = false) {
	const [owner, name] = request.repo.split("/");
	const { data } = api("POST", "graphql", "-f", `query=${publicationSourceQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `tag=${ref}`);
	const repository = data?.repository;
	const branch = repository?.defaultBranchRef;
	if (branch?.name !== request.branch)
		throw new Error("The repository default branch changed or cannot be confirmed. Validate and approve the current default branch.");
	if (branch.target?.oid !== request.sourceSha)
		throw new Error("The default branch tip no longer matches the approved SHA. Validate and approve the current tip.");
	if (allowMissingTag && repository.ref === null) return false;
	if (repository.ref?.target?.__typename !== "Commit" || repository.ref.target.oid !== request.sourceSha)
		throw new Error("The release tag does not name the approved commit. Inspect the tag before retrying.");
	return true;
}

export async function publishStagedRelease(request, directory, version, api = githubApi) {
	const tag = `v${version}`, ref = `refs/tags/${tag}`;
	const repo = `repos/${request.repo}`, releases = `${repo}/releases`;
	const names = releaseAssets(version);
	const checksumsFile = path.join(directory, checksums), notesFile = path.join(directory, notes);
	const body = readFileSync(notesFile, "utf8");
	const digests = readFileSync(checksumsFile, "utf8").trimEnd().split("\n").map(line => line.slice(0, 64));
	digests.push(await sha256File(checksumsFile));

	const existing = api("GET", `${releases}?per_page=100`, "--paginate", "--slurp");
	if (existing.some(page => page.some(release => release.tag_name === tag)))
		throw new Error(`A release or draft already uses ${tag}. Inspect it before retrying.`);
	if (!checkPublicationSource(request, ref, api, true)) {
		api("POST", `${repo}/git/refs`, "-f", `ref=${ref}`, "-f", `sha=${request.sourceSha}`);
		checkPublicationSource(request, ref, api);
	}
	const draft = api("POST", releases, "-f", `tag_name=${tag}`, "-f", `target_commitish=${request.sourceSha}`,
		"-f", `name=paotui ${version}`, "-F", `body=@${notesFile}`, "-F", "draft=true");
	const release = `${releases}/${draft.id}`, upload = `https://uploads.github.com/${release}/assets`;
	if (!Number.isSafeInteger(draft.id) || draft.id < 1 || draft.draft !== true || draft.tag_name !== tag ||
		draft.upload_url?.split("{", 1)[0] !== upload)
		throw new Error("GitHub did not return the expected draft release. Inspect the release state before retrying.");
	for (const name of names) {
		api("POST", `${upload}?name=${encodeURIComponent(name)}`, "-H", "Content-Type: application/octet-stream",
			"--input", path.join(directory, name));
	}
	const staged = api("GET", release);
	if (staged.id !== draft.id || staged.draft !== true || staged.tag_name !== tag || staged.body !== body ||
		staged.assets.length !== names.length || names.some((name, i) => !staged.assets.some(asset =>
			asset.name === name && asset.state === "uploaded" && asset.digest === `sha256:${digests[i]}`)))
		throw new Error("The draft does not match the approved release files and notes. Inspect the draft before retrying.");

	// Keep the fresh branch and tag snapshot last. GitHub has no conditional release mutation for these refs.
	checkPublicationSource(request, ref, api);
	const published = api("PATCH", release, "-F", "draft=false");
	if (published.id !== draft.id || published.draft !== false || published.tag_name !== tag)
		throw new Error("GitHub did not confirm publication of the approved draft. Inspect the release state before retrying.");
	return published.html_url;
}

function requireSupportedHost() {
	const unsupported = unsupportedHost();
	if (unsupported) throw new Error(unsupported);
}

async function promoteCandidate(directory) {
	const request = readPromotionRequest(process.env);
	requireSupportedHost();
	const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("The release version must be X.Y.Z.");
	const base = `repos/${request.repo}/actions`;
	const runPath = `${base}/runs/${request.runId}`;
	const artifactPath = `${base}/artifacts/${request.artifactId}`;
	const run = githubApi("GET", runPath);
	checkCandidateIdentity(request, run, githubApi("GET", artifactPath));
	checkValidationJobs(request, githubApi("GET", `${runPath}/attempts/${run.run_attempt}/jobs?per_page=100`));

	const scratch = mkdtempSync(path.join(tmpdir(), "paotui-release-candidate-"));
	try {
		const archive = path.join(scratch, "candidate.zip");
		const fd = openSync(archive, "wx");
		try {
			execFileSync("gh", ["api", "--method", "GET", `${artifactPath}/zip`], { stdio: ["ignore", fd, "inherit"], windowsHide: true });
		} finally {
			closeSync(fd);
		}
		await stageReleaseFiles(archive, directory, version, request.digest);
		await checkArchivePair(directory, version, path.join(scratch, "unpacked"));
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	console.log(await publishStagedRelease(request, directory, version));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const [, , command, directory, version, output] = process.argv;
		if (command === "publish" && directory) await promoteCandidate(directory);
		else if (command === "check-retained" && directory && version) checkRetainedReleaseFiles(directory, version);
		else if (command === "check-archives" && directory && version && output) {
			requireSupportedHost();
			await checkArchivePair(directory, version, output);
		} else throw new Error("Usage: stage-release-candidate.mjs publish <dir> | check-retained <dir> <version> | check-archives <dir> <version> <out>");
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
