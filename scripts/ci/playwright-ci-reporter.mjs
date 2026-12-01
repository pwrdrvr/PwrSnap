import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sameTestIds } from "./retry-failures.mjs";

export default class CiRetryReporter {
  errors = 0;

  onBegin(config, suite) {
    this.suite = suite;
    const tests = suite.allTests();
    this.selectedIds = tests.map((test) => test.id);
    const files = tests.map((test) => path.relative(config.rootDir, test.location.file).split(path.sep).join("/"));
    this.selection = { mode: config.metadata?.ciSelection ?? "unknown", files: [...new Set(files)].sort() };
  }

  onError() {
    this.errors++;
  }

  onEnd(result) {
    const destination = process.env.PWRSNAP_CI_TEST_REPORT;
    if (!destination) throw new Error("PWRSNAP_CI_TEST_REPORT is required");
    mkdirSync(path.dirname(destination), { recursive: true });
    const tests = this.suite?.allTests().map((test) => ({
      id: test.id,
      name: test.titlePath().filter(Boolean).join(" > "),
      outcome: test.outcome(),
      completed: test.results.length > 0
        && test.results.every((attempt) => attempt.status !== "interrupted")
        && (test.outcome() !== "skipped" || test.expectedStatus === "skipped"),
    })) ?? [];
    writeFileSync(destination, JSON.stringify({
      selection: this.selection,
      status: result.status,
      complete: result.status !== "interrupted" && tests.length > 0
        && sameTestIds(this.selectedIds, tests.map((test) => test.id))
        && tests.every((test) => test.completed),
      errors: this.errors,
      tests,
    }));
  }
}
