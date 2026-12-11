// Command-bus registration for the `float-over:*` commands. The
// renderer's float-over countdown calls `float-over:dismiss` when it
// auto-dismisses, and `float-over:tuck` when it runs out while
// enrichment is still going; the dock's tabs, the rail beside the
// toast open snaps through `float-over:open`.

import { err, ok } from "@pwrsnap/shared";
import { bus } from "../command-bus";
import {
  dismissFloatOver,
  floatOverCapabilities,
  openFloatOverCapture,
  tuckFloatOver
} from "../float-over";

const CAPTURE_ID_MAX_CHARS = 200;

function isCaptureId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= CAPTURE_ID_MAX_CHARS;
}

function invalid(message: string) {
  return err({ kind: "validation" as const, code: "invalid_request", message });
}

export function registerFloatOverHandlers(): void {
  bus.register("float-over:dismiss", async () => {
    dismissFloatOver();
    return ok(undefined);
  });

  bus.register("float-over:capabilities", async () => ok(floatOverCapabilities()));

  bus.register("float-over:tuck", async (req) =>
    ok(tuckFloatOver({ markOnly: (req as { markOnly?: unknown } | null)?.markOnly === true }))
  );

  bus.register("float-over:open", async (req) => {
    if (!isCaptureId((req as { captureId?: unknown } | null)?.captureId)) {
      return invalid("float-over:open needs a captureId");
    }
    openFloatOverCapture(req.captureId);
    return ok(undefined);
  });
}
