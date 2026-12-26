import { wrap } from "@seatd/gym";
import { host, lamp } from "./lamp.ts";

export default wrap("trial", host(lamp, "record"));
