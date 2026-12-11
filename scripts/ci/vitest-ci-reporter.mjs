import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { sameTestIds, unitCompletionProblems } from "./retry-failures.mjs";

const maxLoggedFailures = 20;

function excerpt(text, maxBytes) {
  if (typeof text !== "string" || !text) return undefined;
  const plain = stripVTControlCharacters(text);
  if (Buffer.byteLength(plain) <= maxBytes) return plain;
  const prefix = Buffer.from(plain.slice(0, maxBytes)).subarray(0, maxBytes - 3);
  // Drop an incomplete UTF-8 sequence before adding the three-byte ellipsis.
  return `${new TextDecoder().decode(prefix, { stream: true })}…`;
}

function describeFailure(error) {
  const stackFrame = typeof error?.stack === "string"
    ? error.stack.match(/^[ \t]*at (.+:\d+:\d+\)?)$/m)?.[1]
    : undefined;
  return {
    message: excerpt(error?.message, 1024) ?? "Vitest reported no error message",
    diff: excerpt(error?.diff, 4096),
    stackLocation: excerpt(stackFrame, 512),
  };
}

function selectionName(test) {
  if (!test.name) return test.fullName; // Reporter fixtures may supply only fullName.
  const names = [test.name];
  for (let parent = test.parent; parent && parent.type === "suite"; parent = parent.parent) names.unshift(parent.name);
  return names.join(" ");
}

function moduleKey(module) {
  return JSON.stringify([module.project.name, module.moduleId]);
}

function testKey(module, id) {
  return JSON.stringify([module.project.name, module.moduleId, id]);
}

// Keep this report separate from the JSON timings report and from console logs.
export default class CiRetryReporter {
  loggedFailures = 0;
  requestedSuitesMatch = true;
  planned = [];
  finished = [];
  collected = [];
  startedTests = new Set();
  finishedTests = new Set();
  collectedSkips = new Map();

  onInit(context) {
    this.context = context;
  }

  async onTestRunStart(specifications) {
    // Vitest announces the full workspace here, then applies the configured
    // sequencer's shard inside the pool. Use that same selection so the
    // completeness check covers this lane rather than every lane.
    if (process.env.PWRSNAP_UNIT_SELECTION === "suites") {
      const files = specifications.map((spec) => path.relative(process.cwd(), spec.moduleId).split(path.sep).join("/"));
      this.requestedSuitesMatch = sameTestIds(JSON.parse(process.env.PWRSNAP_RELATED_FILES), files);
    }
    const selected = this.context.config.shard
      ? await new this.context.config.sequence.sequencer(this.context).shard([...specifications])
      : specifications;
    this.planned = selected.map((specification) => JSON.stringify([specification.project.name, specification.moduleId]));
  }

  onTestModuleEnd(module) {
    this.finished.push(moduleKey(module));
  }

  onTestModuleCollected(module) {
    const key = moduleKey(module);
    const tests = [...module.children.allTests()];
    this.collected.push({ key, ids: tests.map((test) => test.id) });
    // Vitest can report a descendant of a skipped suite as pending at the end
    // even after sending its result event. Record the explicit skip before
    // execution; a later hook failure or interruption cannot manufacture it.
    const skipped = new Set();
    for (const test of tests) {
      let declaredSkip = test.options.mode === "skip" || test.options.mode === "todo";
      for (let parent = test.parent; parent?.type === "suite"; parent = parent.parent) {
        if (parent.options.mode === "skip" || parent.options.mode === "todo") declaredSkip = true;
      }
      if (declaredSkip) skipped.add(test.id);
    }
    this.collectedSkips.set(key, skipped);
  }

  onTestCaseReady(test) {
    this.startedTests.add(testKey(test.module, test.id));
  }

  onTestCaseResult(test) {
    this.finishedTests.add(testKey(test.module, test.id));
    if (this.loggedFailures >= maxLoggedFailures) return;
    const { state, errors } = test.result();
    if (state !== "failed") return;

    // The default reporter prints details at run end, which CI timeouts can preempt.
    const { message, diff, stackLocation } = describeFailure(errors?.[0]);
    const name = [excerpt(test.module.project.name, 512), excerpt(test.fullName, 512)].filter(Boolean).join(" > ");
    const lines = [name, message, diff, stackLocation].filter(Boolean).join("\n").split(/\r\n|\r|\n/);
    this.context.logger.error(`Vitest failure observed:\n${lines.map((line) => `  | ${line}`).join("\n")}`);
    this.loggedFailures++;
  }

  onTestRunEnd(modules, unhandledErrors, reason) {
    const destination = process.env.PWRSNAP_CI_TEST_REPORT;
    if (!destination) throw new Error("PWRSNAP_CI_TEST_REPORT is required");
    const suites = modules.map((module) => ({
      project: module.project.name,
      file: module.moduleId,
      key: moduleKey(module),
      errors: module.errors().length
        + [...module.children.allSuites()].reduce((sum, suite) => sum + suite.errors().length, 0),
      tests: [...module.children.allTests()].map((test) => ({
        id: test.id,
        name: test.fullName,
        selectionName: selectionName(test),
        ...(test.result().state === "failed" ? { failure: describeFailure(test.result().errors?.[0]) } : {}),
        state: test.result().state === "pending"
          && this.finishedTests.has(testKey(module, test.id))
          && this.collectedSkips.get(moduleKey(module))?.has(test.id)
          ? "skipped" : test.result().state,
        mode: test.options.mode,
        started: this.startedTests.has(testKey(module, test.id)),
        completed: this.finishedTests.has(testKey(module, test.id)),
      })),
    }));
    mkdirSync(path.dirname(destination), { recursive: true });
    const completedModules = new Set(this.finished);
    const problems = unitCompletionProblems({ reason, planned: this.planned, finished: this.finished, modules: suites, collected: this.collected });
    if (!this.requestedSuitesMatch) problems.push("Discovered suites differ from the requested files");
    const selection = process.env.PWRSNAP_WINDOWS_NATIVE_CLIPBOARD_SMOKE === "1" ? { mode: "native-clipboard-smoke" }
      : process.env.PWRSNAP_UNIT_SELECTION
        ? { ...JSON.parse(process.env.PWRSNAP_UNIT_SCOPE ?? "{}"), mode: process.env.PWRSNAP_UNIT_SELECTION } : { mode: "unknown" };
    if (selection.mode === "related" || selection.mode === "suites" || selection.mode === "native-clipboard-smoke") {
      const files = this.planned.map((key) => path.relative(process.cwd(), JSON.parse(key)[1]).split(path.sep).join("/"));
      selection.files = [...new Set(files)].sort();
    }
    writeFileSync(destination, JSON.stringify({
      selection,
      complete: problems.length === 0,
      reason,
      completion: {
        problems: problems.slice(0, 20),
        problemCount: problems.length,
        plannedModules: this.planned.length,
        finishedModules: this.finished.length,
        collectedTests: this.collected.reduce((sum, item) => sum + item.ids.length, 0),
        reportedTests: suites.reduce((sum, suite) => sum + suite.tests.length, 0),
        unfinishedModules: this.planned.filter((key) => !completedModules.has(key)).map((key) => JSON.parse(key)),
      },
      unhandledErrors: unhandledErrors.length,
      suites,
    }));
  }
}
