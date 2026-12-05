import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

type View = "overview" | "candidate" | "exam" | "results";
type ApiResult = { status: number; data: unknown };
type RazorpaySuccess = {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
};

declare global {
  interface Window {
    Razorpay?: new (options: {
      key: string;
      order_id: string;
      amount: number;
      currency: string;
      name: string;
      description: string;
      prefill: { name: string; contact: string };
      handler: (response: RazorpaySuccess) => void;
      modal: { ondismiss: () => void };
    }) => { open: () => void };
  }
}

async function loadRazorpayCheckout() {
  if (window.Razorpay) return true;
  return new Promise<boolean>(resolve => {
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve(Boolean(window.Razorpay));
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

function App() {
  const [role, setRole] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [candidate, setCandidate] = useState("CAND-0001");
  const [question, setQuestion] = useState("1");
  const [publishMinute, setPublishMinute] = useState("");
  const [revision, setRevision] = useState("1");
  const [view, setView] = useState<View>("overview");
  const [health, setHealth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [lastResult, setLastResult] = useState<ApiResult | null>(null);
  const [shiftOneCandidates, setShiftOneCandidates] = useState<string[]>([]);

  const isController = role === "controller";
  const canCandidate = role === "candidate" || isController;
  const canReadPayment = canCandidate || role === "finance";
  const canReadCandidateResult = canCandidate || role === "department";
  const canFinance = role === "finance" || isController;
  const canViewResults = isController || role === "department";

  async function apiCall(path: string, method = "GET", body?: unknown): Promise<ApiResult | undefined> {
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(path, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const responseText = await response.text();
      let data: unknown = responseText;
      try {
        data = responseText ? JSON.parse(responseText) : null;
      } catch {
        data = responseText;
      }
      const result = { status: response.status, data };
      setLastResult(result);
      if (path === "/api/health" && response.ok && typeof data === "object" && data !== null) {
        setHealth((data as { ok?: boolean }).ok === true);
      }
      if (!response.ok) setNotice(`Request failed (${response.status}). See the response panel for details.`);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Network request failed";
      setNotice(message);
      setLastResult({ status: 0, data: { error: message } });
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password })
      });
      const data = await response.json();
      const { token: accessToken, ...safeData } = data;
      setLastResult({ status: response.status, data: safeData });
      if (!response.ok) {
        setNotice("Sign-in failed. Check the username and password in your local .env file.");
        return;
      }
      setToken(accessToken);
      setRole(data.role);
      if (data.applicantId) setCandidate(data.applicantId);
      setPassword("");
      setView("overview");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sign-in request failed";
      setNotice(message);
    } finally {
      setBusy(false);
    }
  }

  function signOut() {
    setToken("");
    setRole("");
    setLastResult(null);
    setShiftOneCandidates([]);
    setView("overview");
  }

  async function runAllocation() {
    const result = await apiCall("/api/allocate", "POST");
    if (!result || result.status >= 400 || typeof result.data !== "object" || result.data === null) return;
    const seats = (result.data as { seats?: Array<{ applicantId: string; shift: number; valid: boolean }> }).seats || [];
    setShiftOneCandidates(seats.filter(seat => seat.shift === 1 && seat.valid).map(seat => seat.applicantId));
  }

  async function uploadSampleScan() {
    const suffix = Date.now().toString();
    await apiCall("/api/sheets/upload", "POST", {
      sheetId: `WEB-DEMO-${suffix}`,
      uploadKey: `WEB-DEMO-UPLOAD-${suffix}`,
      applicantId: candidate,
      shift: 1,
      answers: [1, 2, 3, 4]
    });
  }

  async function downloadCard() {
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(`/api/admit-cards/${encodeURIComponent(candidate)}/pdf`, {
        headers: { authorization: `Bearer ${token}` }
      });
      if (!response.ok) {
        const data = await response.json();
        setLastResult({ status: response.status, data });
        setNotice(`PDF request failed (${response.status}).`);
        return;
      }
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = `admit-card-${candidate}.pdf`;
      link.click();
      URL.revokeObjectURL(objectUrl);
      setLastResult({ status: response.status, data: { downloaded: true, applicantId: candidate } });
    } catch (error) {
      const message = error instanceof Error ? error.message : "PDF download failed";
      setNotice(message);
      setLastResult({ status: 0, data: { error: message } });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void apiCall("/api/health");
  }, []);

  if (!token) {
    return <main className="login-page">
      <section className="login-aside">
        <div className="brand"><span className="brand-mark">P</span><span>ParikshaHub</span></div>
        <div className="login-message">
          <span className="eyebrow">EXAMINATION OPERATIONS</span>
          <h1>One place to run the examination lifecycle.</h1>
          <p>Explore candidate services, centre allocation, scanning, scoring and published results in the local demo.</p>
        </div>
        <div className="login-foot">Local assessment prototype · No real candidate data</div>
      </section>
      <section className="login-content">
        <form className="login-card" onSubmit={login}>
          <span className="eyebrow">WELCOME BACK</span>
          <h2>Sign in to your workspace</h2>
          <p>Use an account configured in your local <code>.env</code> file.</p>
          <label>Username
            <input autoComplete="username" value={username} onChange={event => setUsername(event.target.value)} required />
          </label>
          <label>Password
            <input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
          </label>
          <button className="button button-primary button-wide" disabled={busy}>
            {busy ? "Signing in..." : "Sign in"}
          </button>
          {notice && <p className="notice notice-error">{notice}</p>}
          <div className="login-help">
            <strong>What you can explore</strong>
            <span>Payments and admit cards</span>
            <span>Centre allocation and exam processing</span>
            <span>Result publication and delivery workflows</span>
          </div>
        </form>
      </section>
    </main>;
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">P</span><span>ParikshaHub</span></div>
      <div className="sidebar-caption">WORKSPACE</div>
      <nav className="nav-list" aria-label="Main navigation">
        <NavButton active={view === "overview"} onClick={() => setView("overview")} label="Overview" icon="OV" />
        <NavButton active={view === "candidate"} onClick={() => setView("candidate")} label="Candidate services" icon="CA" />
        {isController &&
          <NavButton active={view === "exam"} onClick={() => setView("exam")} label="Exam operations" icon="EX" />}
        {canViewResults &&
          <NavButton active={view === "results"} onClick={() => setView("results")} label="Results & delivery" icon="RE" />}
      </nav>
      <div className="sidebar-bottom">
        <span className={`status-dot ${health ? "is-online" : ""}`} />
        <div><strong>{health ? "API connected" : "API unavailable"}</strong><small>Local environment</small></div>
      </div>
    </aside>

    <div className="main-column">
      <header className="topbar">
        <div className="breadcrumb">Workspace <span>/</span> {viewTitle(view)}</div>
        <div className="account-menu">
          <span className="account-avatar">{role.slice(0, 1).toUpperCase()}</span>
          <div className="account-details"><strong>{username}</strong><small>{role}</small></div>
          <button className="button button-quiet" onClick={signOut}>Sign out</button>
        </div>
      </header>

      <main className="page-content">
        {view === "overview" && <Overview
          role={role}
          health={health}
          busy={busy}
          onHealth={() => void apiCall("/api/health")}
          onAllocation={() => void runAllocation()}
          onPayment={() => void apiCall(`/api/payments/${encodeURIComponent(candidate)}/callback`, "POST", { gatewayId: "WEB-DEMO" })}
          onEvents={() => void apiCall("/api/events")}
          canFinance={canFinance}
          isController={isController}
          onCandidate={() => setView("candidate")}
        />}
        {view === "candidate" && <CandidatePage
          candidate={candidate}
          setCandidate={setCandidate}
          canCreateApplication={isController}
          question={question}
          setQuestion={setQuestion}
          canEditCandidate={role !== "candidate"}
          canReadPayment={canReadPayment}
          canUseAdmitCard={canCandidate}
          canReadResult={canReadCandidateResult}
          canFileObjection={role === "candidate" || isController}
          busy={busy}
          run={apiCall}
          downloadCard={() => void downloadCard()}
        />}
        {view === "exam" && <ExamPage
          candidate={candidate}
          shiftOneCandidates={shiftOneCandidates}
          busy={busy}
          run={apiCall}
          token={token}
          runAllocation={() => void runAllocation()}
          uploadSampleScan={() => void uploadSampleScan()}
        />}
        {view === "results" && <ResultsPage
          candidate={candidate}
          publishMinute={publishMinute}
          setPublishMinute={setPublishMinute}
          revision={revision}
          setRevision={setRevision}
          isController={isController}
          busy={busy}
          run={apiCall}
        />}

        {notice && <div className="notice notice-error page-notice">{notice}</div>}
        <section className="response-card">
          <div className="section-heading response-heading">
            <div><span className="eyebrow">LIVE API RESPONSE</span><h2>Activity details</h2></div>
            {lastResult && <span className={`response-status ${lastResult.status >= 200 && lastResult.status < 300 ? "status-success" : "status-error"}`}>
              {lastResult.status === 0 ? "Network error" : `HTTP ${lastResult.status}`}
            </span>}
          </div>
          <pre className="response-output">{lastResult ? JSON.stringify(lastResult.data, null, 2) : "Choose an action above to see what the application does."}</pre>
        </section>
        <footer className="page-footer">ParikshaHub · Local demo · Actions call the running API</footer>
      </main>
    </div>
  </div>;
}

function NavButton(props: { active: boolean; onClick: () => void; label: string; icon: string }) {
  return <button className={`nav-button ${props.active ? "nav-active" : ""}`} onClick={props.onClick}>
    <span className="nav-icon">{props.icon}</span>{props.label}
  </button>;
}

function Overview(props: {
  role: string;
  health: boolean;
  busy: boolean;
  canFinance: boolean;
  isController: boolean;
  onHealth: () => void;
  onAllocation: () => void;
  onPayment: () => void;
  onEvents: () => void;
  onCandidate: () => void;
}) {
  return <>
    <div className="page-title-row">
      <div><span className="eyebrow">YOUR EXAM WORKSPACE</span><h1>Overview</h1>
        <p>Monitor the demo platform and jump into a workflow.</p></div>
      <button className="button button-secondary" onClick={props.onHealth} disabled={props.busy}>
        <span className={`status-dot ${props.health ? "is-online" : ""}`} /> Check API
      </button>
    </div>

    <section className="metric-grid">
      <MetricCard title="API status" value={props.health ? "Connected" : "Check status"} detail="Application service" tone={props.health ? "green" : "amber"} />
      <MetricCard title="Signed in as" value={titleCase(props.role)} detail="Access-controlled workspace" tone="blue" />
      <MetricCard title="Services" value="6 workflows" detail="Payments to result delivery" tone="violet" />
    </section>

    <div className="section-heading"><div><span className="eyebrow">QUICK ACTIONS</span><h2>Run a workflow</h2></div></div>
    <section className="workflow-grid">
      {props.isController && <ActionCard
        icon="01" title="Allocate exam centres" description="Assign eligible paid applicants to available seats while respecting accessibility capacity."
        button="Run allocation" disabled={props.busy} onClick={props.onAllocation}
      />}
      {props.canFinance && <ActionCard
        icon="02" title="Simulate payment" description="Record a duplicate-safe demo payment for the selected candidate."
        button="Confirm demo payment" disabled={props.busy} onClick={props.onPayment}
      />}
      {props.isController && <ActionCard
        icon="03" title="Review event activity" description="Inspect the application event stream and recent domain workflow events."
        button="Load events" disabled={props.busy} onClick={props.onEvents}
      />}
      <ActionCard
        icon="04" title="Candidate services" description="Look up payment status, generate an admit card, download its PDF or view a published result."
        button="Open candidate services" disabled={false} onClick={props.onCandidate}
      />
    </section>

    <section className="info-banner">
      <div className="info-mark">i</div>
      <div><strong>Provider configuration is optional</strong><p>Without provider credentials, payment and delivery use local simulators. Configured Razorpay, Twilio and department webhook actions use the server-side provider settings.</p></div>
    </section>
  </>;
}

function CandidatePage(props: {
  candidate: string;
  setCandidate: (value: string) => void;
  canCreateApplication: boolean;
  question: string;
  setQuestion: (value: string) => void;
  canEditCandidate: boolean;
  canReadPayment: boolean;
  canUseAdmitCard: boolean;
  canReadResult: boolean;
  canFileObjection: boolean;
  busy: boolean;
  run: (path: string, method?: string, body?: unknown) => Promise<ApiResult | undefined>;
  downloadCard: () => void;
}) {
  const id = encodeURIComponent(props.candidate);
  const [name, setName] = useState("");
  const [districts, setDistricts] = useState("North");
  const [accessibility, setAccessibility] = useState("");
  const [phone, setPhone] = useState("");
  const [paymentError, setPaymentError] = useState("");
  async function createApplication() {
    const result = await props.run("/api/applications", "POST", {
      name,
      phone,
      districtPreferences: districts.split(",").map(district => district.trim()).filter(Boolean),
      ...(accessibility ? { accessibility } : {})
    });
    if (result?.status === 201 && typeof result.data === "object" && result.data !== null) {
      const applicantId = (result.data as { id?: unknown }).id;
      if (typeof applicantId === "string") props.setCandidate(applicantId);
    }
  }
  async function startPayment() {
    setPaymentError("");
    const orderResult = await props.run(`/api/payments/${id}/order`, "POST");
    if (!orderResult || orderResult.status >= 400 ||
      typeof orderResult.data !== "object" || orderResult.data === null) return;
    const order = orderResult.data as {
      keyId?: unknown;
      orderId?: unknown;
      amount?: unknown;
      currency?: unknown;
      applicantId?: unknown;
    };
    if (typeof order.keyId !== "string" || typeof order.orderId !== "string" ||
      typeof order.amount !== "number" || order.currency !== "INR") return;
    if (!await loadRazorpayCheckout()) {
      setPaymentError("Razorpay Checkout could not be loaded. Check the browser network connection and retry.");
      return;
    }
    const checkout = new window.Razorpay!({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: "INR",
      name: "ParikshaHub",
      description: "Application fee",
      prefill: { name, contact: phone },
      handler: response => {
        void props.run(`/api/payments/${id}/verify`, "POST", response);
      },
      modal: { ondismiss: () => undefined }
    });
    checkout.open();
  }
  return <>
    <PageTitle eyebrow="APPLICANT WORKFLOWS" title="Candidate services" subtitle="Check a candidate's payment, admit card, result and objection status." />
    {props.canCreateApplication && <section className="form-card application-form">
      <div><span className="eyebrow">REGISTRATION</span><h2>Create a candidate application</h2>
        <p>Register demo data, then use its candidate ID for payment, allocation and admit-card workflows.</p></div>
      <label>Candidate name
        <input value={name} onChange={event => setName(event.target.value)} placeholder="Candidate name" />
      </label>
      <label>Phone number (E.164)
        <input type="tel" value={phone} onChange={event => setPhone(event.target.value)}
          placeholder="+14155552671" autoComplete="tel" />
      </label>
      <label>District preferences
        <input value={districts} onChange={event => setDistricts(event.target.value)} placeholder="North, South" />
      </label>
      <label>Accessibility
        <select value={accessibility} onChange={event => setAccessibility(event.target.value)}>
          <option value="">None</option>
          <option value="ground-floor">Ground floor</option>
          <option value="scribe">Scribe</option>
          <option value="both">Ground floor and scribe</option>
        </select>
      </label>
      <button className="button button-primary" disabled={props.busy || !name.trim() || !districts.trim() ||
          !/^\+[1-9]\d{7,14}$/.test(phone)}
        onClick={() => void createApplication()}>Register candidate</button>
    </section>}
    <section className="form-card candidate-selector">
      <label>Candidate ID
        <input value={props.candidate} onChange={event => props.setCandidate(event.target.value)} disabled={!props.canEditCandidate} />
      </label>
      {!props.canEditCandidate && <span className="field-note">Your account is limited to this applicant ID.</span>}
    </section>
    <section className="workflow-grid candidate-actions">
      <ActionCard icon="₹" title="Payment status" description="Check the saved payment state for this candidate."
        button="Check payment" disabled={props.busy || !props.canReadPayment}
        onClick={() => void props.run(`/api/payments/${id}`)} />
      {props.canUseAdmitCard && <ActionCard icon="₹" title="Pay application fee"
        description="Open Razorpay checkout. The default proposed fee is ₹100; the server controls the actual configured amount."
        button="Pay securely" disabled={props.busy} onClick={() => void startPayment()} />}
      {paymentError && <p className="notice notice-error">{paymentError}</p>}
      <ActionCard icon="AD" title="Admit card" description="Check card generation or request a new version."
        button="Check card status" disabled={props.busy || !props.canUseAdmitCard}
        onClick={() => void props.run(`/api/admit-cards/${id}`)} />
      <ActionCard icon="GO" title="Generate admit card" description="Queue a new admit-card PDF for this candidate."
        button="Generate card" disabled={props.busy || !props.canUseAdmitCard}
        onClick={() => void props.run(`/api/admit-cards/${id}/generate`, "POST")} />
      <ActionCard icon="PDF" title="Download card PDF" description="Download the current generated card from object storage."
        button="Download PDF" disabled={props.busy || !props.canUseAdmitCard} onClick={props.downloadCard} />
      <ActionCard icon="RS" title="Exam result" description="View the candidate's result after it has been published."
        button="View result" disabled={props.busy || !props.canReadResult}
        onClick={() => void props.run(`/api/results/${id}`)} />
    </section>
    {props.canFileObjection && <section className="form-card objection-form">
      <div><span className="eyebrow">AFTER RESULTS</span><h2>File an answer-key objection</h2>
        <p>Paid demo applicants can submit one idempotent objection per question.</p></div>
      <label>Question number
        <input type="number" min="1" value={props.question} onChange={event => props.setQuestion(event.target.value)} />
      </label>
      <button className="button button-primary" disabled={props.busy || !props.candidate || Number(props.question) < 1}
        onClick={() => void props.run("/api/objections", "POST", { applicantId: props.candidate, question: Number(props.question) })}>
        Submit objection
      </button>
    </section>}
  </>;
}

function ExamPage(props: {
  candidate: string;
  token: string;
  shiftOneCandidates: string[];
  busy: boolean;
  run: (path: string, method?: string, body?: unknown) => Promise<ApiResult | undefined>;
  runAllocation: () => void;
  uploadSampleScan: () => void;
}) {
  const [centreId, setCentreId] = useState("");
  const [district, setDistrict] = useState("North");
  const [seats, setSeats] = useState("30");
  const [groundFloorSeats, setGroundFloorSeats] = useState("10");
  const [scribeSeats, setScribeSeats] = useState("5");
  const [keyShift, setKeyShift] = useState("1");
  const [keyVersion, setKeyVersion] = useState("1");
  const [keyAnswers, setKeyAnswers] = useState("1,2,3,4");
  const [normalizationVersion, setNormalizationVersion] = useState("2");
  const [normalization, setNormalization] = useState([1, 2, 3].map(shift => ({
    shift, shiftMean: "0", shiftStandardDeviation: "1", overallMean: "0", overallStandardDeviation: "1"
  })));
  const [reviewSheetId, setReviewSheetId] = useState("");
  const [reviewAnswers, setReviewAnswers] = useState("");
  const [scanFile, setScanFile] = useState<File | null>(null);
  const [scanShift, setScanShift] = useState("1");
  const [handwritten, setHandwritten] = useState(false);
  const [scanError, setScanError] = useState("");
  const [reviewImageUrl, setReviewImageUrl] = useState("");

  useEffect(() => () => {
    if (reviewImageUrl) URL.revokeObjectURL(reviewImageUrl);
  }, [reviewImageUrl]);

  async function uploadScanImage() {
    if (!scanFile) return;
    setScanError("");
    const imageData = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error("Could not read the selected scan image."));
      reader.onerror = () => reject(new Error("Could not read the selected scan image."));
      reader.readAsDataURL(scanFile);
    }).catch(error => {
      setScanError(error instanceof Error ? error.message : "Could not read the selected image.");
      return "";
    });
    if (!imageData) return;
    const fileKey = scanFile.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
    await props.run("/api/scans/ocr", "POST", {
      applicantId: props.candidate,
      shift: Number(scanShift),
      uploadKey: `web-${scanFile.size}-${scanFile.lastModified}-${fileKey}`,
      handwritten,
      imageData
    });
  }

  async function loadReviewImage() {
    if (!reviewSheetId.trim()) return;
    setScanError("");
    try {
      const response = await fetch(`/api/sheets/${encodeURIComponent(reviewSheetId.trim())}/image`, {
        headers: { authorization: `Bearer ${props.token}` }
      });
      if (!response.ok) {
        setScanError(`Could not load the scan image (HTTP ${response.status}).`);
        return;
      }
      setReviewImageUrl(URL.createObjectURL(await response.blob()));
    } catch (error) {
      setScanError(error instanceof Error ? error.message : "Could not load the scan image.");
    }
  }

  function parsedAnswers(value: string): (number[] | null)[] | undefined {
    const questions = value.split(",").map(question => question.trim());
    if (!questions.length || questions.some(question =>
      question !== "-" && (!question || question.split("|").some(answer => !/^\d+$/.test(answer)))
    )) return undefined;
    return questions.map(question => question === "-"
      ? null
      : [...new Set(question.split("|").map(Number))]);
  }

  async function saveAnswerKey() {
    const answers = parsedAnswers(keyAnswers);
    if (!answers || !Number.isInteger(Number(keyShift)) || !Number.isInteger(Number(keyVersion))) return;
    await props.run("/api/answer-keys", "POST", {
      shift: Number(keyShift), version: Number(keyVersion), answers
    });
  }

  async function saveNormalization() {
    await props.run("/api/normalization-versions", "POST", {
      version: Number(normalizationVersion),
      parameters: normalization.map(parameter => ({
        shift: parameter.shift,
        shiftMean: Number(parameter.shiftMean),
        shiftStandardDeviation: Number(parameter.shiftStandardDeviation),
        overallMean: Number(parameter.overallMean),
        overallStandardDeviation: Number(parameter.overallStandardDeviation)
      }))
    });
  }

  function updateNormalization(
    shift: number,
    field: "shiftMean" | "shiftStandardDeviation" | "overallMean" | "overallStandardDeviation",
    value: string
  ) {
    setNormalization(current => current.map(parameter =>
      parameter.shift === shift ? { ...parameter, [field]: value } : parameter
    ));
  }

  const validCentre = Number.isInteger(Number(seats)) && Number(seats) > 0 &&
    Number.isInteger(Number(groundFloorSeats)) && Number(groundFloorSeats) >= 0 &&
    Number(groundFloorSeats) <= Number(seats) &&
    Number.isInteger(Number(scribeSeats)) && Number(scribeSeats) >= 0 &&
    Number(scribeSeats) <= Number(seats);
  const validKey = Number.isInteger(Number(keyShift)) && Number(keyShift) >= 1 && Number(keyShift) <= 3 &&
    Number.isInteger(Number(keyVersion)) && Number(keyVersion) >= 1 && Boolean(parsedAnswers(keyAnswers));
  const validNormalization = Number.isInteger(Number(normalizationVersion)) && Number(normalizationVersion) >= 1 &&
    normalization.every(parameter =>
      Number.isFinite(Number(parameter.shiftMean)) &&
      Number.isFinite(Number(parameter.shiftStandardDeviation)) &&
      Number(parameter.shiftStandardDeviation) > 0 &&
      Number.isFinite(Number(parameter.overallMean)) &&
      Number.isFinite(Number(parameter.overallStandardDeviation)) &&
      Number(parameter.overallStandardDeviation) > 0
    );

  return <>
    <PageTitle eyebrow="CONTROLLER WORKSPACE" title="Exam operations" subtitle="Allocate centres, review scan submissions and run scoring." />
    <section className="form-card centre-form">
      <div><span className="eyebrow">CENTRE MANAGEMENT</span><h2>Add an examination centre</h2>
        <p>Configure shift capacity and reserved accessibility seats before allocation.</p></div>
      <label>Centre ID<input value={centreId} onChange={event => setCentreId(event.target.value)} placeholder="CTR-E-1" /></label>
      <label>District<input value={district} onChange={event => setDistrict(event.target.value)} /></label>
      <label>Total seats<input type="number" min="1" value={seats} onChange={event => setSeats(event.target.value)} /></label>
      <label>Ground-floor seats<input type="number" min="0" value={groundFloorSeats} onChange={event => setGroundFloorSeats(event.target.value)} /></label>
      <label>Scribe seats<input type="number" min="0" value={scribeSeats} onChange={event => setScribeSeats(event.target.value)} /></label>
      <button className="button button-primary" disabled={props.busy || !centreId.trim() || !district.trim() || !validCentre}
        onClick={() => void props.run("/api/centres", "POST", {
          id: centreId.trim(), district: district.trim(), seats: Number(seats),
          groundFloorSeats: Number(groundFloorSeats), scribeSeats: Number(scribeSeats)
        })}>Add centre</button>
    </section>
    <section className="form-card answer-key-form">
      <div><span className="eyebrow">SCORING SETUP</span><h2>Configure an answer key</h2>
        <p>Comma-separated questions; use <code>|</code> for multiple correct options and <code>-</code> for a dropped question.</p></div>
      <label>Shift<input type="number" min="1" max="3" value={keyShift} onChange={event => setKeyShift(event.target.value)} /></label>
      <label>Key version<input type="number" min="1" value={keyVersion} onChange={event => setKeyVersion(event.target.value)} /></label>
      <label className="wide-input">Answers<input value={keyAnswers} onChange={event => setKeyAnswers(event.target.value)} /></label>
      <button className="button button-primary" disabled={props.busy || !validKey}
        onClick={() => void saveAnswerKey()}>Save answer key</button>
    </section>
    <section className="form-card normalization-form">
      <div><span className="eyebrow">SCORING SETUP</span><h2>Configure normalization</h2>
        <p>All three shifts are required. Standard deviations must be greater than zero.</p></div>
      <label>Normalization version<input type="number" min="1" value={normalizationVersion}
        onChange={event => setNormalizationVersion(event.target.value)} /></label>
      <div className="normalization-grid">
        {normalization.map(parameter => <fieldset key={parameter.shift}>
          <legend>Shift {parameter.shift}</legend>
          <label>Shift mean<input type="number" step="any" value={parameter.shiftMean}
            onChange={event => updateNormalization(parameter.shift, "shiftMean", event.target.value)} /></label>
          <label>Shift SD<input type="number" min="0.000001" step="any" value={parameter.shiftStandardDeviation}
            onChange={event => updateNormalization(parameter.shift, "shiftStandardDeviation", event.target.value)} /></label>
          <label>Overall mean<input type="number" step="any" value={parameter.overallMean}
            onChange={event => updateNormalization(parameter.shift, "overallMean", event.target.value)} /></label>
          <label>Overall SD<input type="number" min="0.000001" step="any" value={parameter.overallStandardDeviation}
            onChange={event => updateNormalization(parameter.shift, "overallStandardDeviation", event.target.value)} /></label>
        </fieldset>)}
      </div>
      <button className="button button-primary" disabled={props.busy || !validNormalization}
        onClick={() => void saveNormalization()}>Save normalization</button>
    </section>
    <section className="workflow-grid">
      <ActionCard icon="01" title="Centre allocation" description="Run the deterministic allocator against paid candidates and centre capacity."
        button="Allocate seats" disabled={props.busy} onClick={props.runAllocation} />
      <ActionCard icon="02" title="Sample scan" description={`Upload a sample response sheet for ${props.candidate} to demonstrate scan ingestion.`}
        button="Upload sample scan" disabled={props.busy} onClick={props.uploadSampleScan} />
      <ActionCard icon="03" title="Manual review queue" description="Inspect corrupt and uncertain scans waiting for controller review."
        button="Load review queue" disabled={props.busy} onClick={() => void props.run("/api/sheets/review-queue")} />
      <ActionCard icon="04" title="Scoring" description="Score accepted, present response sheets against the active answer key and normalization version."
        button="Score sheets" disabled={props.busy} onClick={() => void props.run("/api/score", "POST")} />
      <ActionCard icon="05" title="Attendance" description={props.shiftOneCandidates.length
        ? `${props.shiftOneCandidates.length} candidates are allocated to shift 1. Reconcile all as present for this demo.`
        : "Run allocation first to load the candidates assigned to shift 1."}
        button="Mark shift 1 present" disabled={props.busy || props.shiftOneCandidates.length === 0}
        onClick={() => void props.run("/api/attendance/reconcile", "POST", {
          shift: 1, presentApplicantIds: props.shiftOneCandidates
        })} />
    </section>
    <section className="form-card scan-upload-form">
      <div><span className="eyebrow">OCR SCAN INTAKE</span><h2>Upload a printed answer sheet</h2>
        <p>Use a clear PNG/JPEG with answers printed as <code>1:A 2:B 3:C</code>. Handwritten or uncertain scans are sent to manual review.</p></div>
      <label>Candidate ID<input value={props.candidate} readOnly /></label>
      <label>Shift<input type="number" min="1" max="3" value={scanShift}
        onChange={event => setScanShift(event.target.value)} /></label>
      <label>Answer sheet image<input type="file" accept="image/png,image/jpeg"
        onChange={event => setScanFile(event.target.files?.[0] || null)} /></label>
      <label className="checkbox-label">
        <input type="checkbox" checked={handwritten} onChange={event => setHandwritten(event.target.checked)} />
        This sheet contains handwritten answers
      </label>
      <button className="button button-primary" disabled={props.busy || !scanFile ||
        scanFile.size > 2 * 1024 * 1024 || !Number.isInteger(Number(scanShift)) ||
        Number(scanShift) < 1 || Number(scanShift) > 3}
        onClick={() => void uploadScanImage()}>Upload and process scan</button>
      {scanFile && scanFile.size > 2 * 1024 * 1024 &&
        <p className="notice notice-error">Image must be no larger than 2 MiB.</p>}
    </section>
    <section className="form-card review-form">
      <div><span className="eyebrow">MANUAL REVIEW</span><h2>Correct a scan</h2>
          <p>Use a sheet ID from the review queue, inspect its source image, then enter corrected answers separated by commas.</p></div>
      <label>Sheet ID<input value={reviewSheetId} onChange={event => setReviewSheetId(event.target.value)} placeholder="Sheet ID from review queue" /></label>
      <button className="button button-secondary" disabled={props.busy || !reviewSheetId.trim()}
        onClick={() => void loadReviewImage()}>View source image</button>
      {reviewImageUrl && <img className="review-image" src={reviewImageUrl} alt="Answer sheet awaiting manual review" />}
      <label>Corrected answers<input value={reviewAnswers} onChange={event => setReviewAnswers(event.target.value)} placeholder="1,2,3,4" /></label>
      <button className="button button-primary" disabled={props.busy || !reviewSheetId.trim() ||
          !reviewAnswers.split(",").every(answer => /^\d+$/.test(answer.trim()))}
          onClick={() => void props.run(`/api/sheets/${encodeURIComponent(reviewSheetId.trim())}/review`, "POST", {
            answers: reviewAnswers.split(",").map(answer => Number(answer.trim()))
          })}>Save reviewed answers</button>
    </section>
    {scanError && <p className="notice notice-error">{scanError}</p>}
    <section className="info-banner">
      <div className="info-mark">i</div>
      <div><strong>Scoring prerequisites</strong><p>Add a key for each populated shift and save a complete normalization version before scoring. The actions above create versioned configurations.</p></div>
    </section>
  </>;
}

function ResultsPage(props: {
  candidate: string;
  publishMinute: string;
  setPublishMinute: (value: string) => void;
  revision: string;
  setRevision: (value: string) => void;
  isController: boolean;
  busy: boolean;
  run: (path: string, method?: string, body?: unknown) => Promise<ApiResult | undefined>;
}) {
  const scheduleNow = () => props.setPublishMinute(toLocalDateTime(new Date(Date.now() - 60_000)));
  return <>
    <PageTitle eyebrow="RESULTS WORKSPACE" title="Results & delivery" subtitle="Schedule publication, inspect merit rankings and deliver a result revision." />
    {props.isController && <section className="form-card publish-form">
      <div><span className="eyebrow">PUBLICATION CONTROL</span><h2>Schedule and publish</h2>
        <p>Publication is gated by the scheduled time and finalized scoring state.</p></div>
      <label>Scheduled publish time
        <input type="datetime-local" value={props.publishMinute}
          onChange={event => props.setPublishMinute(event.target.value)} />
      </label>
      <div className="button-row">
        <button className="button button-secondary" onClick={scheduleNow}>Set time to now</button>
        <button className="button button-primary" disabled={props.busy || !props.publishMinute}
          onClick={() => void props.run("/api/results/schedule", "POST", {
            publishMinute: new Date(props.publishMinute).toISOString()
          })}>
          Save schedule
        </button>
        <button className="button button-dark" disabled={props.busy}
          onClick={() => void props.run("/api/results/publish", "POST")}>Publish results</button>
      </div>
    </section>}
    <section className="workflow-grid">
      <ActionCard icon="01" title="Merit list" description="Read the current immutable ranked result snapshot."
        button="Load merit list" disabled={props.busy}
        onClick={() => void props.run("/api/merit")} />
      <ActionCard icon="02" title="Candidate result" description={`Look up the result for ${props.candidate}.`}
        button="Load candidate result" disabled={props.busy}
        onClick={() => void props.run(`/api/results/${encodeURIComponent(props.candidate)}`)} />
      {props.isController && <ActionCard icon="03" title="Rebuild read model" description="Rebuild the current merit read model from its immutable snapshot."
        button="Rebuild read model" disabled={props.busy}
        onClick={() => void props.run("/api/results/read-model/rebuild", "POST")} />}
    </section>
    <section className="form-card delivery-form">
      <div><span className="eyebrow">DEPARTMENT DELIVERY</span><h2>Send current revision</h2>
        <p>Uses the configured signed HTTPS webhook, or the local simulator when no webhook URL is configured.</p></div>
      <label>Result revision
        <input type="number" min="1" value={props.revision} onChange={event => props.setRevision(event.target.value)} />
      </label>
      <button className="button button-primary" disabled={props.busy || Number(props.revision) < 1}
        onClick={() => void props.run("/api/departments/notify", "POST", {
          endpoint: "department-simulator", revision: Number(props.revision)
        })}>Deliver revision</button>
    </section>
  </>;
}

function MetricCard(props: { title: string; value: string; detail: string; tone: string }) {
  return <article className="metric-card">
    <span className={`metric-icon tone-${props.tone}`} />
    <span className="metric-title">{props.title}</span>
    <strong>{props.value}</strong>
    <small>{props.detail}</small>
  </article>;
}

function ActionCard(props: {
  icon: string;
  title: string;
  description: string;
  button: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return <article className="action-card">
    <span className="action-icon">{props.icon}</span>
    <h3>{props.title}</h3>
    <p>{props.description}</p>
    <button className="button button-secondary action-button" onClick={props.onClick} disabled={props.disabled}>{props.button}</button>
  </article>;
}

function PageTitle(props: { eyebrow: string; title: string; subtitle: string }) {
  return <div className="page-title-row">
    <div><span className="eyebrow">{props.eyebrow}</span><h1>{props.title}</h1><p>{props.subtitle}</p></div>
  </div>;
}

function viewTitle(view: View): string {
  return ({
    overview: "Overview",
    candidate: "Candidate services",
    exam: "Exam operations",
    results: "Results & delivery"
  })[view];
}

function titleCase(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : "Guest";
}

function toLocalDateTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

createRoot(document.getElementById("root")!).render(<App />);
