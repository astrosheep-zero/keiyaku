import { KeiyakuError } from "../../errors.js";

export function authorityCorruptionError(message: string, options?: ErrorOptions): KeiyakuError {
  return new KeiyakuError("authority-corruption", message, { ...options, code: "authority-corruption" });
}
