"use client";

import { useEffect } from "react";
import { keepOn } from "./push-device.js";

/** On every signed-in page, invisible: a phone that said yes stays on the server's list (keepOn). */
export function PushKeeper({ vapidPublicKey }: { vapidPublicKey: string }) {
  useEffect(() => {
    keepOn(vapidPublicKey).catch(() => {}); // tried again on the next page
  }, [vapidPublicKey]);
  return null;
}
