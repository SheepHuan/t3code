import { useEffect, useEffectEvent, useRef, useState } from "react";

const TRANSIENT_RETRY_DELAYS_MS = [800, 2_500, 5_000] as const;

export function isRetryableNetworkImageSrc(src: string | null | undefined): src is string {
  return typeof src === "string" && (src.startsWith("http://") || src.startsWith("https://"));
}

function appendRetryParam(src: string, attempt: number): string {
  try {
    const url = new URL(src);
    url.searchParams.set("_t3r", String(attempt));
    return url.toString();
  } catch {
    return src;
  }
}

type RetryImageState = {
  /** Latest parent `src` prop observed by this retry cycle. */
  readonly propSrc: string | undefined;
  /** Current `src` rendered on the underlying `<img>`. */
  readonly displaySrc: string | undefined;
  /** URL most recently returned by `onRefreshSrc`, so a matching parent update keeps `attempt`. */
  readonly refreshedSrc: string | null;
  /** True while an `onRefreshSrc` call is in flight and may trigger a parent `src` update. */
  readonly refreshing: boolean;
  readonly attempt: number;
  readonly failed: boolean;
};

function initialRetryState(src: string | undefined): RetryImageState {
  return {
    propSrc: src,
    displaySrc: src,
    refreshedSrc: null,
    refreshing: false,
    attempt: 0,
    failed: false,
  };
}

export function useRetryingImageSrc(options: {
  readonly src: string | undefined;
  readonly onRefreshSrc?: (() => Promise<string | null>) | undefined;
}) {
  const { src, onRefreshSrc } = options;
  const [state, setState] = useState<RetryImageState>(() => initialRetryState(src));
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  if (src !== state.propSrc) {
    if (src !== undefined && src === state.refreshedSrc) {
      setState({ ...state, propSrc: src });
    } else if (state.refreshing) {
      setState({
        propSrc: src,
        displaySrc: src,
        refreshedSrc: src ?? null,
        refreshing: false,
        attempt: state.propSrc === undefined ? 0 : state.attempt + 1,
        failed: false,
      });
    } else {
      setState(initialRetryState(src));
    }
  }

  const runRetry = (
    baseSrc: string | undefined,
    currentDisplaySrc: string | undefined,
    nextAttempt: number,
  ) => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setState((current) => ({ ...current, refreshing: true, failed: false }));
    const refresh = onRefreshSrc;
    void Promise.resolve(refresh ? refresh().catch(() => null) : null).then((refreshedUrl) => {
      if (!mountedRef.current) return;
      const freshUrl =
        refreshedUrl && isRetryableNetworkImageSrc(refreshedUrl) ? refreshedUrl : null;
      setState((current) => {
        if (!current.refreshing || current.propSrc !== baseSrc) return current;
        const base = freshUrl ?? baseSrc;
        if (base === undefined) {
          return {
            ...current,
            refreshing: false,
            failed: true,
          };
        }
        return {
          propSrc: current.propSrc,
          displaySrc: base !== currentDisplaySrc ? base : appendRetryParam(base, nextAttempt),
          refreshedSrc: freshUrl,
          refreshing: false,
          attempt: baseSrc === undefined ? 0 : nextAttempt,
          failed: false,
        };
      });
    });
  };

  const retryOnOnline = useEffectEvent(() => {
    if (!state.failed || !isRetryableNetworkImageSrc(src)) return;
    runRetry(src, state.displaySrc, state.attempt + 1);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending retry timers on unmount and retries failed loads when browser connectivity returns
  useEffect(() => {
    mountedRef.current = true;
    const listenOnline = isRetryableNetworkImageSrc(src);
    const handleOnline = () => retryOnOnline();
    if (listenOnline) {
      window.addEventListener("online", handleOnline);
    }
    return () => {
      mountedRef.current = false;
      if (listenOnline) {
        window.removeEventListener("online", handleOnline);
      }
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [src]);

  const handleLoad = () => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (state.failed || state.refreshing || state.attempt !== 0) {
      setState((current) => ({ ...current, failed: false, refreshing: false, attempt: 0 }));
    }
  };

  /** Returns true once automatic retries are exhausted (or not applicable for this URL). */
  const handleError = (): boolean => {
    if (state.refreshing) return false;
    const delayMs = TRANSIENT_RETRY_DELAYS_MS[state.attempt];
    if (delayMs === undefined || !isRetryableNetworkImageSrc(src)) {
      setState((current) =>
        current.failed && !current.refreshing
          ? current
          : { ...current, failed: true, refreshing: false },
      );
      return true;
    }
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
    }
    const nextAttempt = state.attempt + 1;
    const currentDisplaySrc = state.displaySrc;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      runRetry(src, currentDisplaySrc, nextAttempt);
    }, delayMs);
    return false;
  };

  const retryNow = () => {
    if (state.refreshing) return;
    if (onRefreshSrc === undefined && !isRetryableNetworkImageSrc(src)) return;
    runRetry(src, state.displaySrc, state.attempt + 1);
  };

  return {
    displaySrc: state.displaySrc,
    failed: state.failed,
    refreshing: state.refreshing,
    handleLoad,
    handleError,
    retryNow,
  };
}
