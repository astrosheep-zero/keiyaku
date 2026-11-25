export type KeiyakuErrorCategory = "invalid-input" | "authority-corruption" | "aborted" | "internal";

export type KeiyakuErrorCode =
  | "authority-corruption"
  | "debt-authority-corruption"
  | "heart-authority-corruption"
  | "no-git-world"
  | "invalid-world"
  | "settings"
  | "usage"
  | "arc-document"
  | "akuma-name"
  | "akuma-address"
  | "akuma-world-scope"
  | "akuma-busy"
  | "akuma-not-born"
  | "akuma-workdir-missing"
  | "akuma-kill"
  | "akuma-observation"
  | "akuma-provider";

export type NextCall = Readonly<{ verb: "ls"; input: Readonly<{ selector: "aku/" }> }>;

/** Receipt types are augmented by the composition owner without an upward dependency. */
export interface KeiyakuErrorOptions extends ErrorOptions {
  readonly code?: KeiyakuErrorCode;
  readonly next?: NextCall;
}

export class KeiyakuError extends Error {
  readonly category: KeiyakuErrorCategory;
  declare readonly code?: KeiyakuErrorCode;
  declare readonly next?: NextCall;

  constructor(category: KeiyakuErrorCategory, message: string, options: KeiyakuErrorOptions = {}) {
    super(message, options);
    this.name = new.target.name;
    this.category = category;
    Object.defineProperty(this, "category", { writable: false, configurable: false });
    if (options.next !== undefined) {
      const next = Object.freeze({ ...options.next, input: Object.freeze({ ...options.next.input }) });
      Object.defineProperty(this, "next", { value: next, enumerable: true });
    }
    for (const [key, value] of Object.entries(options)) {
      if (key !== "cause" && key !== "next" && value !== undefined)
        Object.defineProperty(this, key, {
          value: typeof value === "object" && value !== null ? Object.freeze(value) : value,
          enumerable: true,
        });
    }
  }
}

/** Attach independently confirmed evidence without editing the original error or losing its owner fields. */
export function attachErrorEvidence(
  reason: unknown,
  evidence: KeiyakuErrorOptions,
  signal?: AbortSignal,
  cause: unknown = reason,
): KeiyakuError {
  const {
    name: _name,
    category: _category,
    ...owner
  } = reason instanceof KeiyakuError ? reason : ({} as Partial<KeiyakuError>);
  return new KeiyakuError(errorCategory(reason, signal), reason instanceof Error ? reason.message : String(reason), {
    ...owner,
    ...evidence,
    cause,
  });
}

export function isKeiyakuError(error: unknown, code?: KeiyakuErrorCode): error is KeiyakuError {
  return error instanceof KeiyakuError && (code === undefined || error.code === code);
}

export function errorCategory(error: unknown, signal?: AbortSignal): KeiyakuErrorCategory {
  if (error instanceof KeiyakuError) return error.category;
  if (signal?.aborted === true && error === signal.reason) return "aborted";
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "aborted";
  return "internal";
}
