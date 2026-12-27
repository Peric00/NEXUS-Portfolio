import { useCallback, useEffect, useState } from "react";
import { createApi } from "./api";
import type { NexusApi } from "./api/types";
import { Home } from "./Home";
import { Login } from "./Login";
import { loadHouse } from "./scene/load";

// A valid session: start downloading the 3D code at once (Home waits for it; errors are shown there).
const preloadHouse = () => { loadHouse().catch(() => {}); };

type Auth = "checking" | "out" | "in";

export function App() {
  const [api, setApi] = useState<NexusApi | null>(null);
  const [auth, setAuth] = useState<Auth>("checking");
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const a = await createApi();
      if (!alive) return;
      setApi(a);
      try {
        const signedIn = await a.isAuthenticated();
        if (signedIn) preloadHouse();
        setAuth(signedIn ? "in" : "out");
      } catch {
        setNotice("Kunde inte kontrollera inloggningen.");
        setAuth("out");
      }
    })();
    return () => { alive = false; };
  }, []);

  const onUnauthorized = useCallback(() => {
    setNotice("Sessionen har gått ut. Logga in igen.");
    setAuth("out");
  }, []);

  const logout = useCallback(async () => {
    try { await api?.logout(); } catch { /* cookie is cleared server-side when reachable */ }
    setNotice(null);
    setAuth("out");
  }, [api]);

  if (!api || auth === "checking") return null;
  if (auth === "out") return <Login api={api} notice={notice} onLoggedIn={() => { preloadHouse(); setNotice(null); setAuth("in"); }} />;
  return <Home api={api} onUnauthorized={onUnauthorized} onLogout={logout} />;
}
