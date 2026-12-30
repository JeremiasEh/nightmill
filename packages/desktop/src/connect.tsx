import { Button } from "@web/components/ui/button.js";
import { Input } from "@web/components/ui/input.js";
import { type FormEvent, useState } from "react";
import { native, reason, type SignIn } from "./native.js";

/**
 * Signs in as the command line does: nightmill shows a code, the person
 * confirms it signed in, in the app's window (in the browser if the web
 * interface opens there), and the app gets a personal token that acts as
 * them. It goes into the Keychain; the window stays signed in, so that
 * "Open nightmill" needs no second login.
 */
export function Connect({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const [address, setAddress] = useState("");
  const [started, setStarted] = useState<SignIn | null>(null);
  const [error, setError] = useState<string | null>(null);

  const start = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      const signIn = await native.signInStart(address);
      setStarted(signIn);
      await native.signInFinish(signIn.id);
      onDone();
    } catch (error) {
      setStarted(null);
      setError(reason(error));
    }
  };
  const cancel = async () => {
    if (started) await native.signInCancel(started.id);
    setStarted(null);
  };

  return (
    <main className="flex h-screen flex-col justify-center gap-4 p-6">
      <div className="space-y-1">
        <h1 className="font-semibold text-lg">Connect to nightmill</h1>
        <p className="text-muted-foreground text-sm">
          The app tells you when something waits for you, and lets you decide right here.
        </p>
      </div>
      {started === null ? (
        <form className="space-y-3" onSubmit={start}>
          <label className="block space-y-1 text-sm" htmlFor="address">
            <span className="block">Address of your nightmill</span>
            <Input
              id="address"
              required
              autoFocus
              placeholder="nightmill.example.com"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
            />
          </label>
          <div className="flex gap-2">
            <Button type="submit">Sign in</Button>
            {onCancel && (
              <Button variant="ghost" type="button" onClick={onCancel}>
                Cancel
              </Button>
            )}
          </div>
          <p className="text-muted-foreground text-xs">
            You sign in to nightmill once, in its window, and confirm the sign-in there. The app
            then holds a personal token that acts as you, kept in the Keychain; you see it, and can
            revoke it, under Your account.
          </p>
        </form>
      ) : (
        <div className="space-y-3" role="status">
          <p className="text-sm">
            {started.inApp
              ? "Sign in in the nightmill window, and confirm this code there:"
              : "Confirm this code in your browser, signed in to nightmill:"}
          </p>
          <p className="font-mono font-semibold text-2xl tracking-widest">{started.code}</p>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => native.signInShow(started.confirm)}>
              Open the page again
            </Button>
            <Button variant="ghost" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
    </main>
  );
}
