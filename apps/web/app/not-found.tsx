import Link from "next/link";

export default function NotFound() {
  return (
    <main id="main" tabIndex={-1}>
      <h1>Not found</h1>
      <p>There is nothing here, or this token cannot see it.</p>
      <p>
        <Link href="/">Back to workspaces</Link>
      </p>
    </main>
  );
}
