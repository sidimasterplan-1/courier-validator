export const config = {
  api: {
    bodyParser: {
      sizeLimit: "20mb",
    },
  },
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { pdfBase64, filename } = req.body;

  if (!pdfBase64) {
    return res.status(400).json({ error: "No PDF data provided" });
  }

  try {
    // Send PDF to Claude — it handles both digital and scanned PDFs natively
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "pdfs-2024-09-25",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 4000,
        system: `You are a logistics data extraction expert. Extract ALL shipment rows from this courier invoice PDF.
Return ONLY a JSON object with this exact structure:
{
  "courier": "<courier company name>",
  "invoiceNumber": "<invoice number if visible>",
  "invoiceDate": "<date if visible>",
  "headers": ["<col1>", "<col2>", ...],
  "rows": [
    { "<col1>": "<value>", "<col2>": "<value>", ... },
    ...
  ]
}
- Include every shipment line item as a row
- Use the actual column names from the invoice as headers
- For scanned documents, do your best to read all text accurately
- Return ONLY valid JSON, no markdown, no explanation`,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                source: {
                  type: "base64",
                  media_type: "application/pdf",
                  data: pdfBase64,
                },
              },
              {
                type: "text",
                text: `Extract all shipment data from this courier invoice${filename ? ` (${filename})` : ""}. Return as JSON only.`,
              },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      return res.status(response.status).json({ error: `Anthropic API error: ${err}` });
    }

    const data = await response.json();
    const text = data.content?.find((b) => b.type === "text")?.text || "";

    // Parse the JSON response
    const clean = text.replace(/```json|```/g, "").trim();
    let extracted;
    try {
      extracted = JSON.parse(clean);
    } catch {
      return res.status(422).json({ error: "Could not parse extracted data", raw: text });
    }

    return res.status(200).json(extracted);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
