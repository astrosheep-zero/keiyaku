export type AkumaLife = "running" | "asleep" | "stranded" | "hung" | "untidy" | "killed";

export function akumaLifecycle(life: AkumaLife | "unborn" | "stillborn"): "active" | "faulted" | "settled" {
  switch (life) {
    case "running":
    case "unborn":
      return "active";
    case "stranded":
    case "hung":
    case "untidy":
      return "faulted";
    case "asleep":
    case "killed":
    case "stillborn":
      return "settled";
  }
}
