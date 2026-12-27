import { useState, type FormEvent } from "react";
import type { NexusApi } from "./api/types";

// Same flow and texts as the Blazor login: POST /api/auth/login sets the session cookie.
export function Login({ api, notice, onLoggedIn }: { api: NexusApi; notice: string | null; onLoggedIn: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(notice);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !password.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (await api.login(password)) { onLoggedIn(); return; }
      setError("Fel lösenord.");
    } catch {
      setError("Kunde inte ansluta till NEXUS.");
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form className="glass" onSubmit={submit} aria-label="Logga in på NEXUS">
        <span className="tag">SÄKER ÅTKOMST</span>
        <h1>NEXUS</h1>
        <p>Ange ditt lösenord för att låsa upp kontrollcentret.</p>
        {__NEXUS_MOCK__ && api.mock && <span className="pill" style={{ alignSelf: "flex-start" }}>Testläge – valfritt lösenord</span>}
        <div className="field">
          <label htmlFor="nexus-password">LÖSENORD</label>
          <input id="nexus-password" type="password" placeholder="Ange ditt lösenord" autoComplete="current-password"
            autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        {error && <p className="err-msg" role="alert">{error}</p>}
        <button type="submit" className="submit" disabled={busy}>{busy ? "Loggar in…" : "Lås upp NEXUS"}</button>
      </form>
    </main>
  );
}
