import { ConflictException } from "@nestjs/common";

/** 409 SLOT_TAKEN: someone else has the time (the overlap constraint, a class, or the engine's check). */
export const slotTaken = () =>
  new ConflictException({
    code: "SLOT_TAKEN",
    message: "That time was just taken. Pick another time.",
  });
