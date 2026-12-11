import { describe, expect, test } from "vitest";
import type { SelectorChooserState } from "@pwrsnap/shared";
import {
  chooserReleased,
  claimChooser,
  newChooserHandoff,
  parseChooserState
} from "../selector-chooser";

const STATE: SelectorChooserState = {
  terminal: "burst",
  captureCursor: false,
  sources: { microphone: true, systemAudio: false },
  cameraOn: false,
  microphoneDevice: null,
  cameraDevice: null,
  burst: { fps: 3, limitSeconds: 10 }
};
const alive = (): boolean => true;

describe("chooser hand-off", () => {
  test("a claim revokes the holder and grants only once it has released", () => {
    const handoff = newChooserHandoff(1);
    expect(claimChooser(handoff, 2, alive)).toEqual([{ displayId: 1, held: false }]);
    expect(claimChooser(handoff, 2, alive)).toEqual([]);
    expect(chooserReleased(handoff, 1, STATE)).toEqual([{ displayId: 2, held: true, state: STATE }]);
    expect(handoff.holder).toBe(2);
  });

  test("an unreadable release still hands the chooser on, with the last good choices", () => {
    const handoff = newChooserHandoff(1);
    claimChooser(handoff, 2, alive);
    chooserReleased(handoff, 1, STATE);
    claimChooser(handoff, 1, alive);
    // Display 2's report could not be read: released anyway, never stuck.
    expect(chooserReleased(handoff, 2, null)).toEqual([{ displayId: 1, held: true, state: STATE }]);
    expect(handoff).toMatchObject({ holder: 1, releasing: null, target: null });
  });

  test("a release from a display that was not asked is ignored", () => {
    const handoff = newChooserHandoff(1);
    expect(chooserReleased(handoff, 2, STATE)).toEqual([]);
    expect(handoff.holder).toBe(1);
  });

  test("a holder that is gone is not waited for", () => {
    const handoff = newChooserHandoff(1);
    expect(claimChooser(handoff, 2, (id) => id !== 1)).toEqual([{ displayId: 2, held: true, state: null }]);
  });
});

test("parseChooserState refuses a malformed report whole", () => {
  expect(parseChooserState(STATE)).toEqual(STATE);
  expect(parseChooserState({ ...STATE, terminal: "video" })).toBeNull();
  expect(parseChooserState({ ...STATE, burst: { fps: 7, limitSeconds: 0 } })).toBeNull();
  expect(parseChooserState({ ...STATE, sources: { microphone: "yes", systemAudio: false } })).toBeNull();
  expect(parseChooserState({ ...STATE, sources: undefined })).toBeNull();
});
