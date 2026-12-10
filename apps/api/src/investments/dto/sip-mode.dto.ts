import { IsIn } from "class-validator";

// PUT /investments/:id/sip/mode — how due instalments are handled.
// ASK = notify me and wait for my confirmation; AUTO = record it on the due date; OFF = no reminders.
export class SipModeDto {
  @IsIn(["OFF", "ASK", "AUTO"])
  mode!: "OFF" | "ASK" | "AUTO";
}
