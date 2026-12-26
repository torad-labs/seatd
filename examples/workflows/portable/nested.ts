import { wrap } from "@seatd/gym";
import { host, lamp } from "./lamp.ts";

export default host(wrap("trial", lamp), "requireLight");
