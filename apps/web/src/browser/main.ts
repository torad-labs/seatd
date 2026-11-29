import { BrowserSession } from "./browser-session.service.ts";

const session = new BrowserSession();
session.start().catch((error: unknown) => session.report(error));
