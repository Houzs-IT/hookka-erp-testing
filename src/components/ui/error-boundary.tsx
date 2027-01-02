import React from "react";
import { TriangleAlert } from "lucide-react";
import { useLocation, useNavigationType } from "react-router-dom";
import { MissingPage, WayOut } from "@/components/missing-page";
import { SheetButton } from "@/components/ui/task-sheet";
import { reportPageBroken } from "@/lib/fe-rum";
import { humanizeError } from "@/lib/humanize-error";
import { dropCopiesAfterCrash } from "@/lib/local-store";
import { isMissingFile } from "@/lib/missing-file";

// ── Types ──────────────────────────────────────────────────────────────────

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: React.ErrorInfo | null;
}

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallback?: React.ReactNode;
}

// ── Class Component ────────────────────────────────────────────────────────

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: null };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    this.setState({ errorInfo });
    console.error("[ErrorBoundary] Caught error:", error, errorInfo);
    // A missing file is reported where it fails (main.tsx), with its name.
    if (!isMissingFile(error)) reportPageBroken("Something went wrong", error);
    // Saved lists outlive a release, so the screen may have been given one it
    // cannot draw. Once without them, before anyone sees an error.
    if (!isMissingFile(error) && dropCopiesAfterCrash()) this.handleReset();
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null });
  };

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }
      return (
        <ErrorFallback
          error={this.state.error}
          errorInfo={this.state.errorInfo}
          onReset={this.handleReset}
        />
      );
    }
    return this.props.children;
  }
}

// ── Fallback UI ────────────────────────────────────────────────────────────

interface ErrorFallbackProps {
  error: Error | null;
  errorInfo?: React.ErrorInfo | null;
  onReset?: () => void;
  reset?: () => void;
}

export function ErrorFallback({ error, errorInfo, onReset, reset }: ErrorFallbackProps) {
  const [showDetails, setShowDetails] = React.useState(false);
  const isDev = import.meta.env.DEV;

  // The worker app and the phone app keep one boundary for all pages, so another page
  // gets its own try. Before it is painted: a page that is loaded opens at once.
  const handleReset = reset ?? onReset;
  const { pathname, search } = useLocation();
  const how = useNavigationType();
  const failedAt = React.useRef({ pathname, search });
  React.useLayoutEffect(() => {
    // The phone's home keeps its views in the query. A query that is only replaced is a page
    // rewriting its own address: opening it again for that could go round and round.
    if (pathname !== failedAt.current.pathname || (search !== failedAt.current.search && how !== "REPLACE")) handleReset?.();
  }, [pathname, search, how, handleReset]);

  if (isMissingFile(error)) return <MissingPage error={error} />;

  return (
    <div className="min-h-[60vh] flex items-center justify-center p-6 bg-[#FAF9F7]">
      <div className="w-full max-w-[440px]">
        <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#9A3A2D]/10 text-[#9A3A2D]" aria-hidden="true">
          <TriangleAlert className="h-7 w-7" />
        </div>
        <h1 className="text-[22px] font-bold leading-tight text-[#1F1D1B]">Something went wrong</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-[#5A5550]">
          {handleReset ? "Try again, or go back to the home page." : "Go back to the home page."}
        </p>

        <div className="mt-6 mb-6 space-y-1">
          {handleReset && <SheetButton onClick={handleReset}>Try Again</SheetButton>}
          <WayOut quiet />
        </div>

        {/* Error details — collapsed by default in prod so the screen
             stays clean, but expandable so the operator can screenshot
             the actual exception when filing a bug. Without this Wei
             Siang can only tell us "Something went wrong"; with it we
             get the message + stack + component path. */}
        {error && (
          <div className="border border-[#E2DDD8] rounded-lg overflow-hidden bg-white">
            <button
              onClick={() => setShowDetails((v) => !v)}
              className="w-full flex items-center justify-between px-4 py-3 text-xs font-semibold text-[#5A5550] hover:bg-[#F5F2ED] transition-colors"
            >
              <span>{isDev ? "Error details (dev only)" : "Error details (tap to expand)"}</span>
              <svg
                className={`h-3.5 w-3.5 transition-transform ${showDetails ? "rotate-180" : ""}`}
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {showDetails && (
              <div className="border-t border-[#E2DDD8] p-4 space-y-3">
                {/* Error message */}
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[#9CA3AF] mb-1">
                    Message
                  </p>
                  <pre className="text-xs text-red-700 bg-red-50 rounded p-3 overflow-auto whitespace-pre-wrap break-words">
                    {humanizeError(error)}
                  </pre>
                </div>

                {/* Stack trace */}
                {error.stack && (
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-[#9CA3AF] mb-1">
                      Stack
                    </p>
                    <pre className="text-[10px] text-[#6B7280] bg-[#FAF9F7] rounded p-3 overflow-auto max-h-48 whitespace-pre-wrap break-words">
                      {error.stack}
                    </pre>
                  </div>
                )}

                {/* Component stack */}
                {errorInfo?.componentStack && (
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-[#9CA3AF] mb-1">
                      Component stack
                    </p>
                    <pre className="text-[10px] text-[#6B7280] bg-[#FAF9F7] rounded p-3 overflow-auto max-h-32 whitespace-pre-wrap break-words">
                      {errorInfo.componentStack}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Wrapper function component for easy use ────────────────────────────────

/**
 * Drop-in wrapper. Wrap any subtree that might throw:
 *
 *   <WithErrorBoundary>
 *     <SomeRiskyComponent />
 *   </WithErrorBoundary>
 */
export function WithErrorBoundary({
  children,
  fallback,
}: {
  children: React.ReactNode;
  fallback?: React.ReactNode;
}) {
  return <ErrorBoundary fallback={fallback}>{children}</ErrorBoundary>;
}
