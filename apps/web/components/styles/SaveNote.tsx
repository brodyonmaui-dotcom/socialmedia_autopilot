import { InlineNotice } from "../ui/index.js";

export type SaveMsg = { tone: "info" | "danger"; text: string } | null;

/** The result line under a save button (announced). */
export function SaveNote({ msg }: { msg: SaveMsg }) {
  return msg ? (
    <InlineNotice tone={msg.tone} live>
      {msg.text}
    </InlineNotice>
  ) : null;
}
