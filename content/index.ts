// ISOLATED-world content runtime entrypoint.
import "./export.ts";
import { bootContentLifecycle } from "./lifecycle.ts";

const contentWindow = window as Window & { __ytdsContentLoaded?: boolean };
if (contentWindow.__ytdsContentLoaded) {
  throw new Error("CaptionAI content runtime was injected twice");
}
contentWindow.__ytdsContentLoaded = true;

void bootContentLifecycle();
