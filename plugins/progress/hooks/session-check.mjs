#!/usr/bin/env node
// SessionStart 훅: 진행 문서의 "최종 갱신" 날짜 이후 쌓인 커밋을 세어, 갱신이 필요하면 컨텍스트로 알린다.
//
// 진행 문서가 없는 저장소에서는 아무것도 하지 않는다 (opt-in).
// git:ship의 마지막 단계 기록(<git-dir>/baton/pipeline.json)에 실패가 남아 있으면 그 원인도 알린다.
// 진행 문서 7절이 "검증 예정"(progress:update pre-verify)이면, 지금 작업 트리에 대한 검사 기록의 실제 결과를 알린다.
// 경로는 DOCS_PROGRESS_PATH(저장소 루트 기준, 기본 docs/PROGRESS.md)로 바꿀 수 있다.
// 차단하지 않는다. 판단할 수 없으면 조용히 통과한다.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const DOC = process.env.DOCS_PROGRESS_PATH ?? "docs/PROGRESS.md";
const STALE_DAYS = 7;

const done = () => process.exit(0);

function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

let input = {};
try {
    input = JSON.parse(readFileSync(0, "utf8"));
} catch {}

let root;
try {
    root = git(input.cwd ?? process.cwd(), "rev-parse", "--show-toplevel");
} catch {
    done();
}

const docPath = path.join(root, DOC);
if (!existsSync(docPath)) done();

const docText = readFileSync(docPath, "utf8");
const updated = docText.match(/최종 갱신:\s*(\d{4}-\d{2}-\d{2})/)?.[1];

let commits = [];
try {
    // 갱신일 당일 커밋은 이미 반영됐을 수 있으므로 다음 날부터 센다. 진행 문서만 바꾼 커밋은 제외한다.
    const since = updated ? ["--since", `${updated} 23:59:59`] : [];
    commits = git(root, "log", "--format=%h %ad %s", "--date=short", ...since, "--", ".", `:(exclude)${DOC}`)
        .split("\n")
        .filter(Boolean);
} catch {
    done();
}

// git:ship이 남긴 마지막 단계 기록에 실패가 있으면 다음 세션에 알린다 (git 플러그인 stage.mjs)
let failure = null;
try {
    const pipeline = JSON.parse(readFileSync(path.resolve(root, git(root, "rev-parse", "--git-path", "baton/pipeline.json")), "utf8"));
    const failed = Object.entries(pipeline.stages ?? {}).find(([, entry]) => entry.status === "failed");
    if (failed) failure = `마지막 git:ship 실행에서 ${failed[0]} 단계가 실패했다 (${failed[1].reason}, ${failed[1].at}). 이어서 작업하면 이 원인부터 본다.`;
} catch {}

// 7절이 "검증 예정"이면 결과는 문서가 아니라 stage.mjs 기록에 있다. 지금 내용 기준으로 그 결과를 알린다.
let pending = null;
if (/검증 예정/.test(docText)) {
    try {
        const { snapshotTree, stageReuse } = await import("../lib/gate-core.mjs");
        const pipeline = JSON.parse(readFileSync(path.resolve(root, git(root, "rev-parse", "--git-path", "baton/pipeline.json")), "utf8"));
        const tree = snapshotTree(root);
        const cache = new Map();
        const label = { passed: "통과", failed: "실패", partial: "일부 범위만 통과", stale: "통과했지만 환경이 다름", unstable: "재사용할 수 없는 통과", changed: "기록 뒤 파일이 바뀜(미확인)", todo: "기록 없음" };
        const results = ["checks", "tests"].map((stage) => {
            const reuse = stageReuse(root, pipeline.stages?.[stage], { fingerprint: pipeline.fingerprint, tree, cache });
            return `${stage} ${label[reuse.status] ?? reuse.status}${reuse.reason ? ` (${reuse.reason})` : ""}`;
        });
        pending = `진행 문서 ${DOC} 7절은 "검증 예정"이고 결과가 적혀 있지 않다. 검사 기록 기준 실제 결과: ${results.join(", ")}. 7절을 통과로 믿지 말고 이 결과를 따른다.`;
    } catch {
        pending = `진행 문서 ${DOC} 7절은 "검증 예정"이고, 지금 내용에 대한 검사 기록을 찾지 못했다. 검증되지 않은 것으로 본다.`;
    }
}

const ageDays = updated ? Math.floor((Date.now() - Date.parse(`${updated}T00:00:00`)) / 86_400_000) : null;
const fresh = updated && (commits.length === 0 || (commits.length < 3 && ageDays < STALE_DAYS));
if (fresh && !failure && !pending) done();

const head = commits.slice(0, 10).join("\n");
const more = commits.length > 10 ? `\n... 외 ${commits.length - 10}개` : "";
const staleNote = fresh
    ? null
    : updated
    ? `진행 문서 ${DOC}의 최종 갱신은 ${updated}(${ageDays}일 전)이고, 그 뒤 반영되지 않은 커밋이 ${commits.length}개 있다:\n${head}${more}\n작업을 시작하기 전에 ${DOC}를 읽되, 위 커밋 내용은 문서에 아직 없다는 점을 감안한다. 이번 세션의 작업을 마칠 때 progress:update 스킬로 문서를 갱신한다.`
      : `진행 문서 ${DOC}에 "최종 갱신: YYYY-MM-DD" 줄이 없어 갱신 시점을 알 수 없다. 작업을 마칠 때 progress:update 스킬로 문서를 갱신해 형식을 맞춘다.`;
const context = [staleNote, failure, pending].filter(Boolean).join("\n\n");

process.stdout.write(
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } })}\n`,
);
