import { MidiMpeInput, type Zone } from "../../platform/midiMpeInput";
import { midiCcState } from "../../audio/midiCcState";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MidiLearnPanel } from "./MidiLearnPanel";
import { cancelMidiLearnArm, processIncomingMidiCc } from "../input/midiLearnStore";
import { createPortal } from "react-dom";
import { useStore } from "../../state/store";
import {
  recordRecentNoteOff,
  recordRecentNoteOn,
  releaseAllRecentNotes,
} from "../../state/retrospectiveCapture";
import { useStepInput } from "../../state/stepInput";
import {
  holdNote,
  updateHeldNoteExpression,
  releaseHeldNote,
  releaseHeldNotesMatching,
  stopPreview,
} from "../../audio/livePreview";
import {
  MIDI_DENIED_MESSAGE,
  MIDI_UNSUPPORTED_MESSAGE,
  listenForMidi,
  requestWebMidi,
  supportsWebMidi,
  type MidiInputInfo,
  type MidiListening,
} from "../../platform/webMidi";

const DEVICE_PREF_KEY = "cts.midiInputName";
const ALL_DEVICES = "";
/** Only MIDI-held notes carry this id prefix; PC keys use their event.code. */
const MIDI_ID_PREFIX = "midi:";
// Choice values: '' = all, 'n:<port name>' (remembered), 'i:<port id>' (this session only).

function readPref(): string {
  try {
    const name = globalThis.localStorage?.getItem(DEVICE_PREF_KEY);
    return name ? `n:${name}` : ALL_DEVICES;
  } catch {
    return ALL_DEVICES;
  }
}

/** Remember only a non-empty port name; never a port id. */
function writePref(choice: string): void {
  if (!choice.startsWith("n:") || choice.length <= 2) return;
  try {
    globalThis.localStorage?.setItem(DEVICE_PREF_KEY, choice.slice(2));
  } catch {
    // UI preference only; storage may be unavailable.
  }
}

/** Compact "MIDI keyboard" entry in the track-list header. Held notes share the live preview with the PC keyboard. */
export function MidiKeyboardControl() {
  const [mpe] = useState(() => new MidiMpeInput());
  // A physical key may stay down long after its preview voice has ended.
  const recentKeys = useRef(new Map<string, string>());
  const [zone, setZone] = useState<Zone>("off");
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [inputs, setInputs] = useState<MidiInputInfo[]>([]);
  const [active, setActive] = useState(false);
  const [choice, setChoice] = useState(readPref);
  const choiceRef = useRef(choice);
  const listeningRef = useRef<MidiListening | null>(null);
  /** Bumped by every enable/disable/unmount so a late permission grant installs nothing. */
  const epochRef = useRef(0);
  const recordingBusy = useStore(
    (s) =>
      s.audioRecordingOperationId !== null ||
      s.automationRecording.ownership !== null,
  );

  choiceRef.current = choice;

  const buttonRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ top: number; left: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (rect)
        setAnchor({
          top: rect.bottom + 4,
          left: Math.max(8, Math.min(rect.left, window.innerWidth - 336)),
        });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  const reset = (device?: string) => {
    mpe.clear(releaseHeldNote, device);
    if (device === undefined) {
      listeningRef.current?.resetParsers();
      releaseHeldNotesMatching(MIDI_ID_PREFIX);
      recentKeys.current.clear();
      releaseAllRecentNotes(MIDI_ID_PREFIX);
      return;
    }
    for (const [id, inputId] of recentKeys.current) {
      if (inputId !== device) continue;
      recentKeys.current.delete(id);
      recordRecentNoteOff(id);
    }
  };
  const teardown = () => {
    epochRef.current += 1;
    cancelMidiLearnArm();
    midiCcState.clear();
    listeningRef.current?.stop();
    listeningRef.current = null;
    reset();
  };

  useEffect(() => {
    const clear = () => reset();
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
      teardown();
    };
  }, []);
  useEffect(() => useStore.subscribe((state, previous) => {
    const switched = state.saveState.activationId !== previous.saveState.activationId || state.project.id !== previous.project.id;
    if (switched) midiCcState.clear();
    if (switched || state.editor.selectedTrackId !== previous.editor.selectedTrackId ||
        state.transport.phase !== previous.transport.phase || state.projectOperationBusy !== previous.projectOperationBusy ||
        state.audioRecordingOperationId !== previous.audioRecordingOperationId ||
        state.automationRecording.ownership !== previous.automationRecording.ownership ||
        state.midiRecordingActive !== previous.midiRecordingActive) reset();
  }), []);
  useEffect(() => {
    if (recordingBusy && listeningRef.current) stopPreview();
  }, [recordingBusy]);

  const enable = async () => {
    if (!supportsWebMidi()) {
      setMessage(MIDI_UNSUPPORTED_MESSAGE);
      return;
    }
    const epoch = ++epochRef.current;
    const result = await requestWebMidi();
    if (epoch !== epochRef.current) return;
    if (result.status === "unsupported") setMessage(MIDI_UNSUPPORTED_MESSAGE);
    else if (result.status === "denied") setMessage(MIDI_DENIED_MESSAGE);
    else {
      teardown();
      listeningRef.current = listenForMidi(
        result.access,
        (info) => {
          const c = choiceRef.current;
          return (
            c === ALL_DEVICES || c === `n:${info.name}` || c === `i:${info.id}`
          );
        },
        {
          onInputsChanged: (list) => {
            setInputs(list);
            setMessage(
              list.length === 0
                ? "MIDI キーボードが見つかりません。つないでから少し待ってください"
                : null,
            );
          },
          onDisconnect: () => {
            if (mpe.zone === "off") reset();
          },
          onDeviceCc: midiCcState.receive,
          onDeviceLost: id => {
            midiCcState.clear(id);
            reset(id);
          },
          onMpe: (id, message) => {
            const s = useStore.getState();
            if (!s.projectOperationBusy && !s.audioRecordingOperationId && !s.automationRecording.ownership && mpe.zone !== "off")
              mpe.receive(id, message, updateHeldNoteExpression);
          },
          onCc: processIncomingMidiCc,
          onNote: (inputId, note) => {
            // One id per device, channel and key: held independently, and never clashes with PC-key ids (event.code).
            const id = `${MIDI_ID_PREFIX}${inputId}:${note.channel}:${note.pitch}`;
            if (note.type === "noteOff") {
              mpe.release(inputId, note.channel, note.pitch);
              releaseHeldNote(id);
              recentKeys.current.delete(id);
              recordRecentNoteOff(id);
              return;
            }
            const state = useStore.getState();
            const track = state.project.tracks.find(
              (t) => t.id === state.editor.selectedTrackId,
            );
            if (!track || track.type !== "instrument") return;
            if (state.projectOperationBusy || state.audioRecordingOperationId || state.automationRecording.ownership) return;
            const key = mpe.zone === "off" ? undefined : mpe.press(inputId, note.channel, note.pitch, id);
            if (mpe.zone !== "off" && !key) return;
            if (key) holdNote(id, track.instrument, note.pitch, note.velocity, track, {
              initial: key.initial ?? {},
              ended: key.ended,
            });
            else if (track.sampler) holdNote(id, track.instrument, note.pitch, note.velocity, track);
            else holdNote(id, track.instrument, note.pitch, note.velocity);
            if (
              state.audioRecordingOperationId === null &&
              !state.midiRecordingActive &&
              !useStepInput.getState().active
            ) {
              recentKeys.current.set(id, inputId);
              recordRecentNoteOn(id, note.pitch, note.velocity);
            }
          },
        },
      );
      setActive(true);
    }
  };

  const disable = () => {
    teardown();
    setActive(false);
    setInputs([]);
    setMessage(null);
  };

  return (
    <div className="pr__popover-anchor midi-keyboard">
      <button
        type="button"
        ref={buttonRef}
        className={
          active
            ? "pr__icon-btn midi-keyboard__toggle is-active"
            : "pr__icon-btn midi-keyboard__toggle"
        }
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        MIDI
      </button>
      {open &&
        anchor &&
        createPortal(
          <div
            className="pr__popover midi-keyboard__panel"
            style={{ top: anchor.top, left: anchor.left, maxHeight: `calc(100vh - ${anchor.top + 8}px)` }}
            role="group"
            aria-label="MIDI キーボード"
          >
            {!active ? (
              <button type="button" onClick={() => void enable()}>
                MIDI キーボードを使う
              </button>
            ) : (
              <>
                <label>
                  入力
                  <select
                    value={choice}
                    onChange={(e) => {
                      setChoice(e.target.value);
                      choiceRef.current = e.target.value;
                      writePref(e.target.value);
                      midiCcState.clear();
                      reset();
                    }}
                  >
                    <option value={ALL_DEVICES}>すべて</option>
                    {inputs.map((input) => (
                      <option
                        key={input.id}
                        value={input.name ? `n:${input.name}` : `i:${input.id}`}
                      >
                        {input.name || "名前のない MIDI 入力"}
                      </option>
                    ))}
                  </select>
                </label>
                <label>MPE 入力
                  <select value={zone} onChange={e => {
                    reset();
                    mpe.zone = e.currentTarget.value as Zone;
                    setZone(mpe.zone);
                  }}>
                    <option value="off">オフ</option>
                    <option value="lower">下側ゾーン（2〜16）</option>
                    <option value="upper">上側ゾーン（1〜15）</option>
                  </select>
                </label>
                {zone !== "off" && <p className="midi-keyboard__hint">鍵盤の音程変化の範囲を ±48 半音に合わせてください。音ごとの変化は試奏専用です。</p>}
                <button type="button" onClick={disable}>
                  使うのをやめる
                </button>
              </>
            )}
            {active && <MidiLearnPanel />}
            {message && <p role="status">{message}</p>}
            {active && (
              <p className="midi-keyboard__hint">
                選んだ楽器トラックの音が、鍵盤を押している間だけ鳴ります。弾いた直後はピアノロールの「ゆらぎ…」から「今の演奏を拾う」で取り込めます。
              </p>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
