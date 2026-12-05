import React, { useState } from "react";
import { createRoot } from "react-dom/client";

function App() {
  const [role, setRole] = useState("candidate");
  const [candidate, setCandidate] = useState("CAND-0001");
  const [output, setOutput] = useState<any>(null);
  async function call(path: string, method = "GET", body?: any) {
    const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    setOutput(await res.json());
  }
  return <main style={{ maxWidth: 960, margin: "40px auto", fontFamily: "system-ui", padding: 20 }}>
    <h1>ParikshaHub</h1>
    <p>Recruitment examination operations demo</p>
    <label>Role <select value={role} onChange={e => setRole(e.target.value)}><option>candidate</option><option>controller</option><option>finance</option><option>department</option></select></label>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: 12, marginTop: 20 }}>
      <button onClick={() => call("/api/health")}>Health</button>
      <button onClick={() => call("/api/allocate", "POST")}>Run allocation</button>
      <button onClick={() => call(`/api/payments/${candidate}/callback`, "POST", { gatewayId: "DEMO-GW" })}>Pay (duplicate-safe)</button>
      <button onClick={() => call(`/api/admit-cards/${candidate}`)}>Admit card status</button>
      <button onClick={() => call(`/api/admit-cards/${candidate}/generate`, "POST")}>Generate admit card</button>
      <button onClick={() => call("/api/score", "POST")}>Score sheets</button>
    </div>
    <div style={{ marginTop: 20 }}>
      <label>Candidate <input value={candidate} onChange={e => setCandidate(e.target.value)} /></label>
    </div>
    <pre style={{ background: "#f4f4f4", padding: 16, minHeight: 120 }}>{JSON.stringify(output, null, 2)}</pre>
  </main>;
}
createRoot(document.getElementById("root")!).render(<App />);
