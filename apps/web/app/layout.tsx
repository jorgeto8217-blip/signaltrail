import type { ReactNode } from "react";
import "./globals.css";

export const metadata = {
  title: "SignalTrail",
  description: "Evidence-backed incident investigation",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to main content
        </a>
        {children}
      </body>
    </html>
  );
}
