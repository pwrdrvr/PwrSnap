import { Component, type ErrorInfo, type ReactNode } from "react";
import { isWindowChromeStage } from "@pwrsnap/shared";
import { PwrSnapMark, PwrSnapWordmark } from "./features/shared/BrandMark";
import { WindowControls } from "./features/shared/WindowControls";
import {
  createRendererErrorReport,
  reportRendererError
} from "./lib/renderer-error-reporting";
import { dispatch } from "./lib/pwrsnap";
import { paintsOwnCaptionButtons, rendererPlatform } from "./lib/window-chrome";

type Props = {
  children: ReactNode;
  stage: string;
};

type State = {
  error: Error | null;
};

function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(String(error));
}

export class RendererErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: normalizeError(error) };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    reportRendererError(
      createRendererErrorReport("error-boundary", error, {
        ...(errorInfo.componentStack !== undefined
          ? { componentStack: errorInfo.componentStack }
          : {}),
        stage: this.props.stage
      })
    );
    console.error("PwrSnap renderer error", {
      stage: this.props.stage,
      error,
      componentStack: errorInfo.componentStack
    });
  }

  render(): ReactNode {
    if (this.state.error === null) return this.props.children;

    const showWindowChrome = isWindowChromeStage(this.props.stage);
    const panel = (
      <div className="renderer-failure__panel">
        <div className="renderer-failure__eyebrow">{this.props.stage}</div>
        <h1 className="renderer-failure__title">Renderer failed to load</h1>
        <p className="renderer-failure__message">
          PwrSnap hit a renderer error while opening this window. Reload the window after the
          underlying error is fixed.
        </p>
        <pre className="renderer-failure__details">
          {this.state.error.name}: {this.state.error.message}
        </pre>
        <div className="renderer-failure__actions">
          <button
            className="renderer-failure__button"
            type="button"
            onClick={() => window.location.reload()}
          >
            Reload window
          </button>
          <button
            className="renderer-failure__button"
            type="button"
            onClick={() => void dispatch("renderer:revealLogFile", {})}
          >
            Reveal Log File
          </button>
        </div>
      </div>
    );

    if (!showWindowChrome) {
      return (
        <div className="renderer-failure" role="alert">
          {panel}
        </div>
      );
    }

    // Frameless Linux windows lose their only drag strip and close/min/max
    // buttons if the error fallback replaces the whole tree. Keep a minimal
    // Pwr-family chrome bar across platforms so crashed windows remain
    // draggable on macOS/Windows and closeable on Linux.
    return (
      <div className="renderer-failure renderer-failure--chrome" role="alert">
        <header className="renderer-failure__chrome">
          <div className="renderer-failure__brand">
            <PwrSnapMark size={20} decorative />
            <PwrSnapWordmark />
          </div>
          {paintsOwnCaptionButtons(rendererPlatform()) ? <WindowControls /> : null}
        </header>
        <div className="renderer-failure__body">{panel}</div>
      </div>
    );
  }
}
