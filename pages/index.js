import { useState, useRef, useCallback } from "react";
import * as XLSX from "xlsx";
import Papa from "papaparse";
import Head from "next/head";

const STEPS = ["clients", "upload", "mapping", "results"];
const defaultClients = [{ id: 1, name: "", markup: "" }];

// ─── File Parsing ─────────────────────────────────────────────────────────────

function parseCsv(file) {
  return new Promise((resolve, reject) => {
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (r) => resolve({ headers: r.meta.fields || [], rows: r.data }),
      error: reject,
    });
  });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function extractPdf(file) {
  const pdfBase64 = await fileToBase64(file);
  const res = await fetch("/api/extract-pdf", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pdfBase64, filename: file.name }),
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || "PDF extraction failed");
  }
  const data = await res.json();
  return {
    headers: data.headers || [],
    rows: data.rows || [],
    meta: { courier: data.courier, invoiceNumber: data.invoiceNumber, invoiceDate: data.invoiceDate },
  };
}

async function parseInvoiceFile(file) {
  if (file.name.toLowerCase().endsWith(".pdf")) return extractPdf(file);
  return parseCsv(file);
}

// ─── AI: Column Mapping Only (server-side proxy, no key in frontend) ──────────

async function aiMapColumns(headers, role) {
  const system = `You are a column mapping expert for logistics/courier data.
Return ONLY a JSON object mapping semantic fields to the best matching header from the list.
Fields needed: ${role === "invoice"
    ? "charge (cost/amount billed), tracking (tracking number), reference (order/reference number), address (ship-to address), service (service type/level), weight"
    : "tracking (tracking number), reference (order/reference number), address (ship-to address), client (client/account name), service (service type), weight"
  }
If no good match exists set it to null. Return ONLY valid JSON, no markdown, no explanation.`;

  const res = await fetch("/api/claude", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system,
      messages: [{ role: "user", content: `Headers: ${JSON.stringify(headers)}` }],
    }),
  });
  if (!res.ok) throw new Error("Column mapping API error");
  const data = await res.json();
  try { return JSON.parse((data.text || "").replace(/```json|```/g, "").trim()); }
  catch { return {}; }
}

// ─── Deterministic Matching Engine ───────────────────────────────────────────

/**
 * Normalize: lowercase, trim, remove spaces/dashes/underscores/dots
 * e.g. "1Z 999 AA1 01 2345 678 9" → "1z999aa1012345678 9" → "1z999aa10123456789"
 */
function norm(val) {
  if (!val) return "";
  return String(val).toLowerCase().replace(/[\s\-_.]/g, "").trim();
}

function parseCharge(val) {
  if (!val) return 0;
  return parseFloat(String(val).replace(/[^0-9.]/g, "")) || 0;
}

function runValidation(invoiceRows, wmsRows, invoiceMap, wmsMap, markup) {
  // ── Build WMS lookup maps ────────────────────────────────────────────────
  const wmsByTracking = new Map(); // normalized tracking → [wmsRow, ...]
  const wmsByReference = new Map(); // normalized reference → [wmsRow, ...]
  const wmsMatchedIndices = new Set(); // track which WMS rows got matched

  wmsRows.forEach((row, idx) => {
    const t = norm(row[wmsMap.tracking]);
    const r = norm(row[wmsMap.reference]);
    if (t) {
      if (!wmsByTracking.has(t)) wmsByTracking.set(t, []);
      wmsByTracking.get(t).push({ row, idx });
    }
    if (r) {
      if (!wmsByReference.has(r)) wmsByReference.set(r, []);
      wmsByReference.get(r).push({ row, idx });
    }
  });

  // ── Detect duplicate invoice keys ────────────────────────────────────────
  const invoiceKeySeen = new Map(); // normKey → first invoice index that used it

  // ── Match each invoice row ───────────────────────────────────────────────
  const matched = [];
  const unmatchedInvoice = [];
  const duplicates = [];

  invoiceRows.forEach((iRow, iIdx) => {
    const invTracking = norm(iRow[invoiceMap.tracking]);
    const invReference = norm(iRow[invoiceMap.reference]);
    const charge = parseCharge(iRow[invoiceMap.charge]);
    const clientCharge = charge * (1 + markup);

    const base = {
      invoiceRow: iRow,
      tracking: iRow[invoiceMap.tracking] || iRow[invoiceMap.reference] || `Row ${iIdx + 1}`,
      reference: iRow[invoiceMap.reference] || "",
      service: iRow[invoiceMap.service] || "",
      weight: iRow[invoiceMap.weight] || "",
      address: iRow[invoiceMap.address] || "",
      courierCharge: charge,
      clientCharge,
    };

    // Duplicate detection — same normalized key used more than once
    const key = invTracking || invReference;
    if (key) {
      if (invoiceKeySeen.has(key)) {
        duplicates.push({ ...base, reason: `Duplicate of row ${invoiceKeySeen.get(key) + 1}` });
        return;
      }
      invoiceKeySeen.set(key, iIdx);
    }

    // 1. Match by tracking number
    if (invTracking && wmsByTracking.has(invTracking)) {
      const hits = wmsByTracking.get(invTracking);
      const hit = hits[0];
      wmsMatchedIndices.add(hit.idx);
      matched.push({ ...base, wmsRow: hit.row, confidence: "High", method: "Tracking number" });
      return;
    }

    // 2. Match by reference number
    if (invReference && wmsByReference.has(invReference)) {
      const hits = wmsByReference.get(invReference);
      const hit = hits[0];
      wmsMatchedIndices.add(hit.idx);
      matched.push({ ...base, wmsRow: hit.row, confidence: "High", method: "Reference number" });
      return;
    }

    // 3. Cross-match: invoice tracking vs WMS reference
    if (invTracking && wmsByReference.has(invTracking)) {
      const hits = wmsByReference.get(invTracking);
      const hit = hits[0];
      wmsMatchedIndices.add(hit.idx);
      matched.push({ ...base, wmsRow: hit.row, confidence: "Medium", method: "Tracking → WMS reference" });
      return;
    }

    // 4. Cross-match: invoice reference vs WMS tracking
    if (invReference && wmsByTracking.has(invReference)) {
      const hits = wmsByTracking.get(invReference);
      const hit = hits[0];
      wmsMatchedIndices.add(hit.idx);
      matched.push({ ...base, wmsRow: hit.row, confidence: "Medium", method: "Reference → WMS tracking" });
      return;
    }

    // 5. No match
    unmatchedInvoice.push({ ...base, reason: "No matching WMS record found" });
  });

  // ── WMS rows with no invoice match ───────────────────────────────────────
  const missingFromInvoice = wmsRows
    .map((row, idx) => ({ row, idx }))
    .filter(({ idx }) => !wmsMatchedIndices.has(idx))
    .map(({ row }) => ({
      tracking: row[wmsMap.tracking] || "",
      reference: row[wmsMap.reference] || "",
      address: row[wmsMap.address] || "",
      service: row[wmsMap.service] || "",
      client: row[wmsMap.client] || "",
    }));

  return { matched, unmatchedInvoice, duplicates, missingFromInvoice };
}

// ─── Excel Export ─────────────────────────────────────────────────────────────

function exportExcel(results, clients, selectedClient, courier, markup) {
  const { matched, unmatchedInvoice, duplicates, missingFromInvoice } = results;
  const client = clients.find((c) => c.id === selectedClient);
  const markupPct = parseFloat(client?.markup || 0);
  const wb = XLSX.utils.book_new();

  const totalInvoiceRows = matched.length + unmatchedInvoice.length + duplicates.length;
  const totalCourier = [...matched, ...unmatchedInvoice, ...duplicates].reduce((s, r) => s + r.courierCharge, 0);
  const totalClient = matched.reduce((s, r) => s + r.clientCharge, 0);
  const margin = totalClient - matched.reduce((s, r) => s + r.courierCharge, 0);

  // 1. Summary
  const summarySheet = XLSX.utils.aoa_to_sheet([
    ["COURIER INVOICE VALIDATION REPORT"],
    [""],
    ["Client", client?.name || ""],
    ["Courier", courier || ""],
    ["Markup", `${markupPct}%`],
    ["Date", new Date().toLocaleDateString()],
    [""],
    ["VALIDATION RESULTS"],
    ["Total Invoice Rows", totalInvoiceRows],
    ["Matched", matched.length],
    ["Unmatched Invoice Rows", unmatchedInvoice.length],
    ["Missing From Invoice (WMS only)", missingFromInvoice.length],
    ["Duplicate Invoice Rows", duplicates.length],
    ["Match Rate", totalInvoiceRows ? `${Math.round((matched.length / totalInvoiceRows) * 100)}%` : "0%"],
    [""],
    ["FINANCIALS"],
    ["Total Courier Cost (all rows)", `$${totalCourier.toFixed(2)}`],
    ["Total Client Invoice (matched only)", `$${totalClient.toFixed(2)}`],
    ["Gross Margin", `$${margin.toFixed(2)}`],
    [""],
    ["SHEETS IN THIS WORKBOOK"],
    ["Matched", "All invoice rows successfully matched to WMS"],
    ["Unmatched Invoice Rows", "Invoice rows with no WMS record — check for billing errors"],
    ["Missing From Invoice", "WMS shipments not billed on this invoice"],
    ["Duplicates", "Invoice rows with duplicate tracking/reference numbers"],
    ["Client Invoice", "Ready-to-send invoice for the client"],
  ]);
  summarySheet["!cols"] = [{ wch: 36 }, { wch: 24 }];
  XLSX.utils.book_append_sheet(wb, summarySheet, "Summary");

  // 2. Matched
  const matchedHeaders = ["#", "Tracking", "Reference", "Service", "Weight", "Address", "Courier Charge", `Client Charge (+${markupPct}%)`, "Confidence", "Match Method"];
  const matchedSheet = XLSX.utils.aoa_to_sheet([
    matchedHeaders,
    ...matched.map((r, i) => [
      i + 1, r.tracking, r.reference, r.service, r.weight, r.address,
      +r.courierCharge.toFixed(2), +r.clientCharge.toFixed(2),
      r.confidence, r.method,
    ]),
    [],
    ["", "", "", "", "", "TOTALS",
      +matched.reduce((s, r) => s + r.courierCharge, 0).toFixed(2),
      +matched.reduce((s, r) => s + r.clientCharge, 0).toFixed(2),
    ],
  ]);
  matchedSheet["!cols"] = [4, 22, 18, 14, 8, 28, 16, 16, 12, 26].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, matchedSheet, "Matched");

  // 3. Unmatched Invoice Rows
  const unmatchedSheet = XLSX.utils.aoa_to_sheet([
    ["⚠️ These invoice rows have no matching WMS record. Verify with the courier before paying."],
    [],
    ["#", "Tracking", "Reference", "Service", "Address", "Courier Charge", "Reason"],
    ...unmatchedInvoice.map((r, i) => [
      i + 1, r.tracking, r.reference, r.service, r.address,
      +r.courierCharge.toFixed(2), r.reason,
    ]),
    [],
    ["", "", "", "", "TOTAL", +unmatchedInvoice.reduce((s, r) => s + r.courierCharge, 0).toFixed(2)],
  ]);
  unmatchedSheet["!cols"] = [4, 22, 18, 14, 28, 16, 32].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, unmatchedSheet, "Unmatched Invoice Rows");

  // 4. Missing From Invoice
  const missingSheet = XLSX.utils.aoa_to_sheet([
    ["⚠️ These WMS shipments were not found on the courier invoice. They may be missing or billed separately."],
    [],
    ["#", "Tracking", "Reference", "Service", "Address", "Client"],
    ...missingFromInvoice.map((r, i) => [
      i + 1, r.tracking, r.reference, r.service, r.address, r.client,
    ]),
  ]);
  missingSheet["!cols"] = [4, 22, 18, 14, 28, 18].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, missingSheet, "Missing From Invoice");

  // 5. Duplicates
  const dupSheet = XLSX.utils.aoa_to_sheet([
    ["⚠️ These invoice rows have duplicate tracking or reference numbers. Do not pay until resolved."],
    [],
    ["#", "Tracking", "Reference", "Service", "Courier Charge", "Reason"],
    ...duplicates.map((r, i) => [
      i + 1, r.tracking, r.reference, r.service,
      +r.courierCharge.toFixed(2), r.reason,
    ]),
    [],
    ["", "", "", "TOTAL", +duplicates.reduce((s, r) => s + r.courierCharge, 0).toFixed(2)],
  ]);
  dupSheet["!cols"] = [4, 22, 18, 14, 16, 32].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, dupSheet, "Duplicates");

  // 6. Client Invoice
  const invoiceSheet = XLSX.utils.aoa_to_sheet([
    [`CLIENT INVOICE`],
    [client?.name || ""],
    [`Courier: ${courier || ""}`],
    [`Date: ${new Date().toLocaleDateString()}`],
    [],
    ["#", "Tracking / Reference", "Service", "Amount"],
    ...matched.map((r, i) => [i + 1, r.tracking || r.reference, r.service, +r.clientCharge.toFixed(2)]),
    [],
    ["", "", "TOTAL", +totalClient.toFixed(2)],
  ]);
  invoiceSheet["!cols"] = [4, 26, 16, 14].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, invoiceSheet, "Client Invoice");

  XLSX.writeFile(wb, `courier-validation-${(client?.name || "report").replace(/\s/g, "-")}-${Date.now()}.xlsx`);
}

// ─── UI Components ────────────────────────────────────────────────────────────

function DropZone({ label, file, onFile, acceptPdf = false }) {
  const ref = useRef();
  const [drag, setDrag] = useState(false);
  const isPdf = file?.name?.toLowerCase().endsWith(".pdf");
  const handleDrop = useCallback((e) => {
    e.preventDefault(); setDrag(false);
    const f = e.dataTransfer.files[0];
    if (f) onFile(f);
  }, [onFile]);
  return (
    <div
      onClick={() => ref.current.click()}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={handleDrop}
      style={{
        border: `2px dashed ${drag ? "#6366f1" : file ? "#22c55e" : "#cbd5e1"}`,
        borderRadius: 12, padding: "28px 20px", cursor: "pointer",
        background: drag ? "#eef2ff" : file ? "#f0fdf4" : "#f8fafc",
        textAlign: "center", transition: "all 0.15s",
      }}
    >
      <input ref={ref} type="file" accept={acceptPdf ? ".csv,.pdf" : ".csv"}
        style={{ display: "none" }}
        onChange={(e) => e.target.files[0] && onFile(e.target.files[0])} />
      <div style={{ fontSize: 28, marginBottom: 6 }}>{file ? (isPdf ? "📄" : "✅") : "📂"}</div>
      <div style={{ fontWeight: 600, color: file ? "#16a34a" : "#334155", fontSize: 14 }}>
        {file ? file.name : label}
      </div>
      {!file && <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 4 }}>{acceptPdf ? "CSV or PDF" : "CSV only"}</div>}
      {file && isPdf && <div style={{ fontSize: 11, color: "#6366f1", marginTop: 3, fontWeight: 600 }}>PDF — AI will extract data</div>}
    </div>
  );
}

function Badge({ text, color }) {
  const c = { green: ["#dcfce7","#15803d"], red: ["#fee2e2","#b91c1c"], yellow: ["#fef9c3","#a16207"], blue: ["#eff6ff","#1d4ed8"], gray: ["#f1f5f9","#475569"] }[color] || ["#f1f5f9","#475569"];
  return <span style={{ background: c[0], color: c[1], borderRadius: 6, padding: "2px 8px", fontSize: 12, fontWeight: 600 }}>{text}</span>;
}

const fieldLabels = { charge:"Charge Amount", tracking:"Tracking #", reference:"Reference #", address:"Ship-to Address", service:"Service Type", weight:"Weight", client:"Client Name" };

const Btn = ({ onClick, label, disabled, color = "#6366f1" }) => (
  <button onClick={onClick} disabled={disabled} style={{ background: color, color: "#fff", border: "none", borderRadius: 8, padding: "11px 22px", fontSize: 14, fontWeight: 600, cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.4 : 1 }}>{label}</button>
);
const BackBtn = ({ onClick }) => (
  <button onClick={onClick} style={{ background: "none", border: "1.5px solid #e2e8f0", borderRadius: 8, padding: "11px 18px", fontSize: 14, cursor: "pointer", color: "#475569" }}>← Back</button>
);

// ─── App ──────────────────────────────────────────────────────────────────────

export default function Home() {
  const [step, setStep] = useState("clients");
  const [clients, setClients] = useState(defaultClients);
  const [selectedClient, setSelectedClient] = useState(null);
  const [courier, setCourier] = useState("");
  const [invoiceFile, setInvoiceFile] = useState(null);
  const [wmsFile, setWmsFile] = useState(null);
  const [invoiceData, setInvoiceData] = useState(null);
  const [wmsData, setWmsData] = useState(null);
  const [invoiceMap, setInvoiceMap] = useState({});
  const [wmsMap, setWmsMap] = useState({});
  const [validationResults, setValidationResults] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingMsg, setLoadingMsg] = useState("");
  const [activeTab, setActiveTab] = useState("matched");

  const addClient = () => setClients([...clients, { id: Date.now(), name: "", markup: "" }]);
  const updateClient = (id, f, v) => setClients(clients.map((c) => c.id === id ? { ...c, [f]: v } : c));
  const removeClient = (id) => setClients(clients.filter((c) => c.id !== id));

  const handleFilesNext = async () => {
    setLoading(true);
    try {
      const isPdf = invoiceFile.name.toLowerCase().endsWith(".pdf");
      setLoadingMsg(isPdf ? "Extracting data from PDF — please wait 15–30 seconds..." : "Reading CSV files...");
      const [inv, wms] = await Promise.all([parseInvoiceFile(invoiceFile), parseCsv(wmsFile)]);
      setInvoiceData(inv); setWmsData(wms);
      if (inv.meta?.courier && !courier) setCourier(inv.meta.courier);
      setLoadingMsg("AI mapping invoice columns...");
      const iMap = await aiMapColumns(inv.headers, "invoice");
      setLoadingMsg("AI mapping WMS columns...");
      const wMap = await aiMapColumns(wms.headers, "wms");
      setInvoiceMap(iMap); setWmsMap(wMap);
      setStep("mapping");
    } catch (e) { alert("Error: " + e.message); }
    setLoading(false);
  };

  const handleRunValidation = () => {
    setLoading(true);
    setLoadingMsg("Running validation...");
    try {
      const client = clients.find((c) => c.id === selectedClient);
      const markup = parseFloat(client?.markup || 0) / 100;
      const results = runValidation(invoiceData.rows, wmsData.rows, invoiceMap, wmsMap, markup);
      setValidationResults(results);
      setActiveTab("matched");
      setStep("results");
    } catch (e) { alert("Validation error: " + e.message); }
    setLoading(false);
  };

  const handleDownload = () => {
    exportExcel(validationResults, clients, selectedClient, courier);
  };

  const handleNewValidation = () => {
    setStep("upload"); setValidationResults(null);
    setInvoiceFile(null); setWmsFile(null); setCourier("");
  };

  // Results display
  const tabs = validationResults ? [
    { key: "matched", label: `✓ Matched`, count: validationResults.matched.length, color: "green" },
    { key: "unmatched", label: `✗ Unmatched`, count: validationResults.unmatchedInvoice.length, color: "red" },
    { key: "missing", label: `⚠ Missing from Invoice`, count: validationResults.missingFromInvoice.length, color: "yellow" },
    { key: "duplicates", label: `⊘ Duplicates`, count: validationResults.duplicates.length, color: "blue" },
  ] : [];

  const activeRows = validationResults ? {
    matched: validationResults.matched,
    unmatched: validationResults.unmatchedInvoice,
    missing: validationResults.missingFromInvoice,
    duplicates: validationResults.duplicates,
  }[activeTab] : [];

  const totalInvoiceRows = validationResults ? validationResults.matched.length + validationResults.unmatchedInvoice.length + validationResults.duplicates.length : 0;
  const totalCourier = validationResults ? [...validationResults.matched, ...validationResults.unmatchedInvoice, ...validationResults.duplicates].reduce((s, r) => s + r.courierCharge, 0) : 0;
  const totalClient = validationResults ? validationResults.matched.reduce((s, r) => s + r.clientCharge, 0) : 0;

  return (
    <>
      <Head>
        <title>Courier Invoice Validator</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </Head>

      {/* Header */}
      <div style={{ background: "#1e293b", padding: "16px 24px", display: "flex", alignItems: "center", gap: 12 }}>
        <div style={{ fontSize: 22 }}>🚚</div>
        <div>
          <div style={{ color: "#fff", fontWeight: 700, fontSize: 16 }}>Courier Invoice Validator</div>
          <div style={{ color: "#94a3b8", fontSize: 12 }}>Deterministic matching · AI-assisted column mapping · Excel export</div>
        </div>
        <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
          {STEPS.map((s, i) => (
            <div key={s} style={{ width: 28, height: 28, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700, background: STEPS.indexOf(step) >= i ? "#6366f1" : "#334155", color: STEPS.indexOf(step) >= i ? "#fff" : "#64748b" }}>{i + 1}</div>
          ))}
        </div>
      </div>

      <div style={{ maxWidth: 900, margin: "0 auto", padding: "28px 16px" }}>

        {/* STEP 1 — Clients */}
        {step === "clients" && (
          <div>
            <h2 style={{ margin: "0 0 4px", color: "#1e293b", fontSize: 20, fontWeight: 700 }}>Client Setup</h2>
            <p style={{ color: "#64748b", margin: "0 0 20px", fontSize: 14 }}>Add your clients and their markup percentages. You can always add more later.</p>
            {clients.map((c) => (
              <div key={c.id} style={{ display: "flex", gap: 10, marginBottom: 10, alignItems: "center" }}>
                <input placeholder="Client name (e.g. ABC Corp)" value={c.name} onChange={(e) => updateClient(c.id, "name", e.target.value)}
                  style={{ flex: 2, padding: "10px 12px", borderRadius: 8, border: "1.5px solid #e2e8f0", fontSize: 14, outline: "none" }} />
                <input placeholder="Markup" type="number" value={c.markup} onChange={(e) => updateClient(c.id, "markup", e.target.value)}
                  style={{ width: 90, padding: "10px 12px", borderRadius: 8, border: "1.5px solid #e2e8f0", fontSize: 14, outline: "none" }} />
                <span style={{ color: "#64748b", fontWeight: 600 }}>%</span>
                <button onClick={() => removeClient(c.id)} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 20 }}>×</button>
              </div>
            ))}
            <button onClick={addClient} style={{ background: "none", border: "1.5px dashed #cbd5e1", borderRadius: 8, padding: "8px 16px", cursor: "pointer", color: "#64748b", fontSize: 13, marginBottom: 24 }}>+ Add Client</button>
            <div><Btn onClick={() => setStep("upload")} label="Next: Upload Files →" disabled={!clients.some((c) => c.name && c.markup)} /></div>
          </div>
        )}

        {/* STEP 2 — Upload */}
        {step === "upload" && (
          <div>
            <h2 style={{ margin: "0 0 4px", color: "#1e293b", fontSize: 20, fontWeight: 700 }}>Upload Files</h2>
            <p style={{ color: "#64748b", margin: "0 0 20px", fontSize: 14 }}>Select client, enter courier name, then upload both files.</p>
            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 6 }}>Client</label>
              <select value={selectedClient || ""} onChange={(e) => setSelectedClient(Number(e.target.value))}
                style={{ padding: "10px 12px", borderRadius: 8, border: "1.5px solid #e2e8f0", fontSize: 14, width: "100%", outline: "none" }}>
                <option value="">— Select client —</option>
                {clients.filter((c) => c.name).map((c) => (
                  <option key={c.id} value={c.id}>{c.name} ({c.markup}% markup)</option>
                ))}
              </select>
            </div>
            <div style={{ marginBottom: 20 }}>
              <label style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 6 }}>Courier Name</label>
              <input placeholder="e.g. FedEx, DHL, UPS..." value={courier} onChange={(e) => setCourier(e.target.value)}
                style={{ padding: "10px 12px", borderRadius: 8, border: "1.5px solid #e2e8f0", fontSize: 14, width: "100%", outline: "none" }} />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 24 }}>
              <div>
                <label style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 8 }}>Courier Invoice <span style={{ color: "#94a3b8", fontWeight: 400 }}>(CSV or PDF)</span></label>
                <DropZone label="Drop courier invoice" file={invoiceFile} onFile={setInvoiceFile} acceptPdf={true} />
              </div>
              <div>
                <label style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 8 }}>WMS Export <span style={{ color: "#94a3b8", fontWeight: 400 }}>(CSV)</span></label>
                <DropZone label="Drop WMS export" file={wmsFile} onFile={setWmsFile} />
              </div>
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <BackBtn onClick={() => setStep("clients")} />
              <Btn onClick={handleFilesNext} label={loading ? loadingMsg : "Next: Review Mapping →"} disabled={!invoiceFile || !wmsFile || !selectedClient || loading} />
            </div>
          </div>
        )}

        {/* STEP 3 — Column Mapping */}
        {step === "mapping" && (
          <div>
            <h2 style={{ margin: "0 0 4px", color: "#1e293b", fontSize: 20, fontWeight: 700 }}>Review Column Mapping</h2>
            <p style={{ color: "#64748b", margin: "0 0 8px", fontSize: 14 }}>AI has mapped your columns. Check and correct anything before running validation.</p>
            <div style={{ background: "#fef9c3", border: "1px solid #fde047", borderRadius: 8, padding: "10px 14px", marginBottom: 20, fontSize: 13, color: "#a16207" }}>
              ⚠️ <strong>Tracking</strong> and <strong>Reference</strong> fields drive all matching. Double-check these before proceeding. <strong>Charge</strong> must also be correct for accurate invoicing.
            </div>
            {[
              { title: "Courier Invoice", map: invoiceMap, setMap: setInvoiceMap, headers: invoiceData?.headers || [], fields: ["charge","tracking","reference","address","service","weight"], required: ["charge","tracking","reference"] },
              { title: "WMS Export", map: wmsMap, setMap: setWmsMap, headers: wmsData?.headers || [], fields: ["tracking","reference","address","client","service","weight"], required: ["tracking","reference"] },
            ].map(({ title, map, setMap, headers, fields, required }) => (
              <div key={title} style={{ background: "#fff", borderRadius: 12, padding: 20, marginBottom: 16, border: "1px solid #e2e8f0" }}>
                <div style={{ fontWeight: 700, color: "#1e293b", marginBottom: 14, fontSize: 15 }}>{title}</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  {fields.map((field) => (
                    <div key={field}>
                      <label style={{ fontSize: 12, color: "#64748b", fontWeight: 600, display: "block", marginBottom: 4 }}>
                        {fieldLabels[field]}
                        {required.includes(field) && <span style={{ color: "#ef4444", marginLeft: 4 }}>*</span>}
                      </label>
                      <select value={map[field] || ""} onChange={(e) => setMap({ ...map, [field]: e.target.value || null })}
                        style={{ width: "100%", padding: "8px 10px", borderRadius: 7, fontSize: 13, outline: "none", border: `1.5px solid ${map[field] ? "#6366f1" : "#e2e8f0"}`, background: map[field] ? "#f5f3ff" : "#fff" }}>
                        <option value="">— Not mapped —</option>
                        {headers.map((h) => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
              </div>
            ))}
            <div style={{ display: "flex", gap: 10 }}>
              <BackBtn onClick={() => setStep("upload")} />
              <Btn onClick={handleRunValidation} label={loading ? loadingMsg : "Run Validation →"} disabled={loading} />
            </div>
          </div>
        )}

        {/* STEP 4 — Results */}
        {step === "results" && validationResults && (
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20 }}>
              <div>
                <h2 style={{ margin: "0 0 4px", color: "#1e293b", fontSize: 20, fontWeight: 700 }}>Validation Results</h2>
                <p style={{ color: "#64748b", margin: 0, fontSize: 14 }}>{clients.find(c => c.id === selectedClient)?.name} · {courier} · {totalInvoiceRows} invoice rows</p>
              </div>
              <Btn onClick={handleDownload} label="⬇ Download Excel" color="#16a34a" />
            </div>

            {/* Financial summary */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 12, marginBottom: 16 }}>
              {[
                ["Total Courier Cost", `$${totalCourier.toFixed(2)}`, "#ef4444"],
                ["Client Invoice (matched)", `$${totalClient.toFixed(2)}`, "#16a34a"],
                ["Gross Margin", `$${(totalClient - validationResults.matched.reduce((s,r)=>s+r.courierCharge,0)).toFixed(2)}`, "#6366f1"],
              ].map(([label, value, color]) => (
                <div key={label} style={{ background: "#fff", borderRadius: 10, padding: "14px 16px", border: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: 12, color: "#64748b", marginBottom: 4 }}>{label}</div>
                  <div style={{ fontSize: 20, fontWeight: 700, color }}>{value}</div>
                </div>
              ))}
            </div>

            {/* Exceptions banner */}
            {(validationResults.unmatchedInvoice.length > 0 || validationResults.duplicates.length > 0 || validationResults.missingFromInvoice.length > 0) && (
              <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 10, padding: "12px 16px", marginBottom: 16, fontSize: 13, color: "#b91c1c" }}>
                ⚠️ <strong>Action required:</strong>
                {validationResults.unmatchedInvoice.length > 0 && ` ${validationResults.unmatchedInvoice.length} invoice rows have no WMS match.`}
                {validationResults.duplicates.length > 0 && ` ${validationResults.duplicates.length} duplicate invoice rows detected.`}
                {validationResults.missingFromInvoice.length > 0 && ` ${validationResults.missingFromInvoice.length} WMS shipments missing from invoice.`}
                {" "}See the Exceptions sheets in the Excel download.
              </div>
            )}

            {/* Tabs */}
            <div style={{ display: "flex", gap: 6, marginBottom: 0, borderBottom: "2px solid #e2e8f0" }}>
              {tabs.map((t) => (
                <button key={t.key} onClick={() => setActiveTab(t.key)} style={{
                  padding: "8px 16px", fontSize: 13, cursor: "pointer", fontWeight: activeTab === t.key ? 700 : 400,
                  background: "none", border: "none",
                  borderBottom: `3px solid ${activeTab === t.key ? "#6366f1" : "transparent"}`,
                  color: activeTab === t.key ? "#6366f1" : "#64748b",
                  marginBottom: -2,
                }}>
                  {t.label} <span style={{ background: "#f1f5f9", borderRadius: 10, padding: "1px 7px", fontSize: 11, marginLeft: 4 }}>{t.count}</span>
                </button>
              ))}
            </div>

            {/* Table */}
            <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderTop: "none", borderRadius: "0 0 12px 12px", overflow: "hidden", marginBottom: 16 }}>
              <div style={{ overflowX: "auto" }}>
                {activeTab === "matched" && (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                    <thead><tr style={{ background: "#f8fafc" }}>
                      {["Tracking", "Reference", "Service", "Courier $", "Client $", "Confidence", "Method"].map(h => (
                        <th key={h} style={{ padding: "10px 14px", textAlign: "left", fontWeight: 600, color: "#475569", borderBottom: "1px solid #e2e8f0", whiteSpace: "nowrap" }}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>{validationResults.matched.map((r, i) => (
                      <tr key={i} style={{ borderBottom: "1px solid #f1f5f9", background: i % 2 ? "#fafafa" : "#fff" }}>
                        <td style={{ padding: "9px 14px", fontFamily: "monospace", fontSize: 12, maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.tracking}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b", fontSize: 12 }}>{r.reference || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b" }}>{r.service || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#ef4444", fontWeight: 600 }}>${r.courierCharge.toFixed(2)}</td>
                        <td style={{ padding: "9px 14px", color: "#16a34a", fontWeight: 600 }}>${r.clientCharge.toFixed(2)}</td>
                        <td style={{ padding: "9px 14px" }}><Badge text={r.confidence} color={r.confidence === "High" ? "green" : "yellow"} /></td>
                        <td style={{ padding: "9px 14px", color: "#94a3b8", fontSize: 12 }}>{r.method}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                )}
                {activeTab === "unmatched" && (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                    <thead><tr style={{ background: "#fef2f2" }}>
                      {["Tracking", "Reference", "Service", "Address", "Courier $", "Reason"].map(h => (
                        <th key={h} style={{ padding: "10px 14px", textAlign: "left", fontWeight: 600, color: "#b91c1c", borderBottom: "1px solid #fecaca", whiteSpace: "nowrap" }}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>{validationResults.unmatchedInvoice.map((r, i) => (
                      <tr key={i} style={{ borderBottom: "1px solid #fef2f2", background: i % 2 ? "#fafafa" : "#fff" }}>
                        <td style={{ padding: "9px 14px", fontFamily: "monospace", fontSize: 12 }}>{r.tracking}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b", fontSize: 12 }}>{r.reference || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b" }}>{r.service || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b", fontSize: 12, maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.address || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#ef4444", fontWeight: 600 }}>${r.courierCharge.toFixed(2)}</td>
                        <td style={{ padding: "9px 14px" }}><Badge text={r.reason} color="red" /></td>
                      </tr>
                    ))}</tbody>
                  </table>
                )}
                {activeTab === "missing" && (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                    <thead><tr style={{ background: "#fef9c3" }}>
                      {["Tracking", "Reference", "Service", "Address", "Client"].map(h => (
                        <th key={h} style={{ padding: "10px 14px", textAlign: "left", fontWeight: 600, color: "#a16207", borderBottom: "1px solid #fde047", whiteSpace: "nowrap" }}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>{validationResults.missingFromInvoice.map((r, i) => (
                      <tr key={i} style={{ borderBottom: "1px solid #fef9c3", background: i % 2 ? "#fafafa" : "#fff" }}>
                        <td style={{ padding: "9px 14px", fontFamily: "monospace", fontSize: 12 }}>{r.tracking || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b", fontSize: 12 }}>{r.reference || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b" }}>{r.service || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b", fontSize: 12, maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.address || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b" }}>{r.client || "—"}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                )}
                {activeTab === "duplicates" && (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                    <thead><tr style={{ background: "#eff6ff" }}>
                      {["Tracking", "Reference", "Service", "Courier $", "Reason"].map(h => (
                        <th key={h} style={{ padding: "10px 14px", textAlign: "left", fontWeight: 600, color: "#1d4ed8", borderBottom: "1px solid #bfdbfe", whiteSpace: "nowrap" }}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>{validationResults.duplicates.map((r, i) => (
                      <tr key={i} style={{ borderBottom: "1px solid #eff6ff", background: i % 2 ? "#fafafa" : "#fff" }}>
                        <td style={{ padding: "9px 14px", fontFamily: "monospace", fontSize: 12 }}>{r.tracking}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b", fontSize: 12 }}>{r.reference || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#64748b" }}>{r.service || "—"}</td>
                        <td style={{ padding: "9px 14px", color: "#ef4444", fontWeight: 600 }}>${r.courierCharge.toFixed(2)}</td>
                        <td style={{ padding: "9px 14px" }}><Badge text={r.reason} color="blue" /></td>
                      </tr>
                    ))}</tbody>
                  </table>
                )}
                {activeRows.length === 0 && (
                  <div style={{ padding: 32, textAlign: "center", color: "#94a3b8", fontSize: 14 }}>No rows in this category</div>
                )}
              </div>
            </div>

            <button onClick={handleNewValidation} style={{ background: "none", border: "1.5px solid #e2e8f0", borderRadius: 8, padding: "10px 18px", fontSize: 14, cursor: "pointer", color: "#475569" }}>
              ← New Validation
            </button>
          </div>
        )}
      </div>
    </>
  );
}
