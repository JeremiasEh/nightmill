import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { downloadSecrets } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";

/** The server checks it too. */
const MIN_PASSPHRASE = 16;

/**
 * A download of the secrets a new host needs, such as the key of what the
 * database keeps encrypted: only on request, with the password again, and
 * encrypted with a passphrase of one's own.
 */
export function SecretsDownload({ kubernetes }: { kubernetes: boolean }) {
  const docs = useDocs();
  const [problem, setProblem] = useState<string>();
  const download = useMutation({
    mutationFn: downloadSecrets,
    onSuccess: ({ blob, name }) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const passphrase = String(data.get("passphrase") ?? "");
    if ([...passphrase].length < MIN_PASSPHRASE) {
      setProblem(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
      return;
    }
    if (passphrase !== String(data.get("again") ?? "")) {
      setProblem("The passphrases are not the same.");
      return;
    }
    setProblem(undefined);
    download.mutate(
      { password: String(data.get("password") ?? ""), passphrase },
      { onSuccess: () => form.reset() },
    );
  };
  const error = problem ?? download.error?.message;

  return (
    <details>
      <summary className="cursor-pointer">Download the secrets</summary>
      <div className="mt-2 max-w-xl space-y-3">
        <p className="text-muted-foreground">
          A backup is of no use without the key of what the database keeps encrypted, and a new host
          needs the GitHub App's key too. Download them here, encrypted with a passphrase of yours,
          and keep the file apart from the backups; keep the passphrase somewhere else again, such
          as a password manager. Each download is in the audit log.
        </p>
        <form onSubmit={submit} className="grid gap-3">
          <div className="space-y-1">
            <label htmlFor="secrets-password" className="block">
              Your password, again
            </label>
            <Input
              id="secrets-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="secrets-passphrase" className="block">
              A passphrase for the file
            </label>
            <Input
              id="secrets-passphrase"
              name="passphrase"
              type="password"
              autoComplete="new-password"
              minLength={MIN_PASSPHRASE}
              required
            />
            <p className="text-muted-foreground text-xs">
              At least {MIN_PASSPHRASE} characters, not your password: a few words make a good one.
              Without it, nobody can open the file, not even nightmill.
            </p>
          </div>
          <div className="space-y-1">
            <label htmlFor="secrets-again" className="block">
              The passphrase again
            </label>
            <Input
              id="secrets-again"
              name="again"
              type="password"
              autoComplete="new-password"
              required
            />
          </div>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {download.isSuccess && <p role="status">Downloaded. Keep it apart from the backups.</p>}
          <div>
            <Button type="submit" disabled={download.isPending}>
              {download.isPending ? "Encrypting…" : "Download"}
            </Button>
          </div>
        </form>
        <p className="text-muted-foreground">
          To put them back on a new host, once nightmill runs there, before restoring a backup.{" "}
          <code>./setup.sh</code> keeps them, and gives them to the server's user:
        </p>
        {kubernetes ? (
          <p className="text-muted-foreground">
            Decrypt the file with <code>nightmill secret decrypt</code> and put the files into the
            Secret, as{" "}
            <a
              href={docs("kubernetes.md#backups")}
              className="underline"
              target="_blank"
              rel="noreferrer"
            >
              the documentation
            </a>{" "}
            shows.
          </p>
        ) : (
          <pre className="relative overflow-x-auto rounded bg-muted p-2 text-xs">
            {`read -rs NIGHTMILL_PASSPHRASE && export NIGHTMILL_PASSPHRASE
docker compose exec -T -e NIGHTMILL_PASSPHRASE server nightmill secret decrypt \\
  < nightmill-secrets-<time>.json | tar -x -C secrets/server
./setup.sh && docker compose up -d && docker compose restart server`}
          </pre>
        )}
      </div>
    </details>
  );
}
