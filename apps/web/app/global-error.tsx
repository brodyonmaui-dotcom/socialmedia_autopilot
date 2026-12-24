"use client";

import ErrorPage from "./error.js";
import "./globals.css";

/** The same screen for when the app's frame itself fails (app/layout.tsx): it replaces the layout, so it brings its own html and body. */
export default function GlobalError() {
  return (
    <html lang="en">
      <body className="min-h-screen bg-ds-bg text-ds-text antialiased">
        <title>Something went wrong · My Socials</title>
        <ErrorPage />
      </body>
    </html>
  );
}
