// Phone numbers for the Phase 17 acceptance tests that can't collide across parallel workers or runs: the worker's
// index plus random digits (review item 15). Canadian numbers keep a valid exchange (first digit 2–9).
import { test } from "@playwright/test";

const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");
const worker = () => String(test.info().workerIndex % 10);

/** A Toronto mobile, +1 416 5w x xxxx. */
export const torontoMobile = () => `+14165${worker()}${digits(5)}`;
/** An Indian mobile without the country code (as e2e/phase-7/fixtures phone()), 9w xxxxxxxx. */
export const indianMobile = () => `9${worker()}${digits(8)}`;
