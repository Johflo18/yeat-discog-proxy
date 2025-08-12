import { Readable } from "node:stream";
import cors from "cors";
import { URL } from "node:url";
import fetch from "node-fetch";

const PORT = process.env.PORT || 3001;

// Configuration optimisée pour le streaming audio
const CACHE_TTL = 60 * 60 * 1000;
const REQUEST_TIMEOUT = 20000; // 20 secondes
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB

app.use(cors({
  origin: [
    'http://localhost:3000',
    'https://yeat-discography.netlify.app/', // Remplacez par votre URL de production
  ]
}));
app.get("/ping", (_req, res) => res.type("text/plain").send("pong"));

/* ---------- Utils ---------- */
const UA = "Mozilla/5.0 (yd-proxy)";
const urlCache = new Map();

async function fetchWithTimeout(url, init = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { 
        "User-Agent": UA, 
        "Accept": "*/*", 
        ...(init.headers || {}) 
      }
    });
    clearTimeout(timeout);
    return response;
  } catch (error) {
    clearTimeout(timeout);
    throw error;
  }
}

function looksAudioUrl(u) { 
  return /\.(mp3|m4a|aac|wav|flac|ogg|opus|webm)(\?|#|$)/i.test(u); 
}

function isValidUrl(url) {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/* ---------- Extractors ---------- */
const extractors = {
  "pillows.su": async ({ url, signal }) => {
    if (!isValidUrl(url)) return null;
    if (looksAudioUrl(url)) return { directUrl: url };

    try {
      const mId = url.match(/^https?:\/\/(?:www\.)?pillows\.su\/f\/([A-Za-z0-9]+)/);
      if (mId) {
        return { directUrl: `https://api.pillows.su/api/get/${mId[1]}.ogg` };
      }

      const response = await fetchWithTimeout(url, { 
        headers: { Referer: "https://pillows.su/" },
        signal 
      });
      const html = await response.text();
      const finalUrl = response.url;

      const m = html.match(/<(?:audio|source)[^>]+src=["']([^"']+\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm))["']/i) ||
                html.match(/"(?:file|url|src)"\s*:\s*"(https?:\/\/[^"']+\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm))"/i) ||
                html.match(/https?:\/\/api\.pillows\.su\/[^\s"'<>]+/i) ||
                html.match(/https?:\/\/[^\s"'<>]+?\.(mp3|m4a|aac|wav|flac|ogg|opus|webm)\b/i);

      if (m) {
        const resolved = new URL(m[1] || m[0], finalUrl).toString();
        return { directUrl: resolved };
      }
    } catch (error) {
      console.error("[pillows.su extractor] Error:", error);
    }
    return null;
  },

  "imgur.gg": async ({ url, signal }) => {
    if (!isValidUrl(url)) return null;
    if (looksAudioUrl(url)) return { directUrl: url };

    try {
      // Extraire l'ID du fichier depuis l'URL imgur.gg
      // Format attendu: https://imgur.gg/f/{fileId}
      const fileIdMatch = url.match(/^https?:\/\/(?:www\.)?imgur\.gg\/f\/([A-Za-z0-9]+)/);
      if (!fileIdMatch) {
        console.error("[imgur.gg extractor] Cannot extract file ID from URL:", url);
        return null;
      }

      const fileId = fileIdMatch[1];
      console.log("[imgur.gg extractor] Extracted file ID:", fileId);

      // Récupérer la page HTML pour extraire le nom de fichier complet
      const response = await fetchWithTimeout(url, { 
        signal,
        headers: {
          'Referer': 'https://imgur.gg/',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });

      if (!response.ok) {
        console.error("[imgur.gg extractor] Failed to fetch page:", response.status);
        return null;
      }

      const html = await response.text();
      
      // Chercher le lien direct vers le fichier audio dans le HTML
      const directLinkMatch = html.match(/<a[^>]+href=["'](https:\/\/i\.imgur\.gg\/[^"']+\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)[^"']*)["']/i) ||
                            html.match(/src=["'](https:\/\/i\.imgur\.gg\/[^"']+\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)[^"']*)["']/i) ||
                            html.match(/"url":\s*"(https:\/\/i\.imgur\.gg\/[^"]+\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)[^"]*)"/i) ||
                            html.match(/https:\/\/i\.imgur\.gg\/[A-Za-z0-9\-._@%]+\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)/i);

      if (directLinkMatch) {
        const directUrl = directLinkMatch[1] || directLinkMatch[0];
        console.log("[imgur.gg extractor] Found direct URL:", directUrl);
        return { directUrl };
      }

      // Fallback: essayer avec juste l'ID (certains fichiers peuvent ne pas avoir de nom complet)
      const fallbackUrl = `https://i.imgur.gg/${fileId}`;
      console.log("[imgur.gg extractor] Trying fallback URL:", fallbackUrl);

      // Vérifier si le fichier existe avec une requête HEAD
      const headResponse = await fetchWithTimeout(fallbackUrl, { 
        method: 'HEAD',
        signal,
        headers: {
          'Referer': 'https://imgur.gg/',
          'Accept': 'audio/*,*/*'
        }
      });

      const contentType = headResponse.headers.get('content-type') || '';
      console.log("[imgur.gg extractor] Fallback Content-Type:", contentType);

      if (headResponse.ok && contentType.startsWith('audio/')) {
        return { directUrl: fallbackUrl };
      }

      console.error("[imgur.gg extractor] No valid audio URL found");
      return null;

    } catch (error) {
      console.error("[imgur.gg extractor] Error:", error);
      return null;
    }
  },

  // ... autres extractors
};

/* ---------- Routes ---------- */
app.get("/resolve", async (req, res) => {
  try {
    const raw = req.query.url;
    if (!raw) return res.status(400).json({ error: "missing url" });
    
    if (!isValidUrl(raw)) {
      return res.status(400).json({ error: "invalid url" });
    }

    // Vérifier le cache
    if (urlCache.has(raw)) {
      const cached = urlCache.get(raw);
      if (Date.now() - cached.timestamp < CACHE_TTL) {
        return res.json({ directUrl: cached.directUrl });
      }
    }

    if (looksAudioUrl(raw)) {
      urlCache.set(raw, { directUrl: raw, timestamp: Date.now() });
      return res.json({ directUrl: raw });
    }

    const hostname = new URL(raw).hostname.replace(/^www\./, "");
    const extractor = extractors[hostname] || extractors["www." + hostname];

    const result = extractor ? await extractor({ url: raw }) : null;
    const directUrl = result?.directUrl || raw;

    urlCache.set(raw, { directUrl, timestamp: Date.now() });
    return res.json({ directUrl });

  } catch (error) {
    console.error("[resolve] Error:", error);
    return res.status(500).json({ 
      error: "resolution failed",
      message: error.message,
      directUrl: req.query.url 
    });
  }
});

app.get("/proxy", async (req, res) => {
  try {
    const raw = req.query.url;
    if (!raw || !isValidUrl(raw)) {
      return res.status(400).send("Invalid or missing url parameter");
    }

    let finalUrl = raw;
    if (!looksAudioUrl(raw)) {
      const hostname = new URL(raw).hostname.replace(/^www\./, "");
      const extractor = extractors[hostname] || extractors["www." + hostname];
      if (extractor) {
        const out = await extractor({ url: raw });
        if (out?.directUrl) finalUrl = out.directUrl;
      }
    }

    // En-têtes CRITIQUES pour le streaming
    const headers = { 
      "User-Agent": UA,
      "Range": req.headers.range || "",
      "Accept-Encoding": "identity" // Désactive la compression pour un streaming précis
    };
    
    if (/\.pillows\.su$/.test(new URL(finalUrl).hostname)) {
      headers["Referer"] = "https://pillows.su/";
    }

    // Ajouter le referer pour imgur.gg
    if (/\.imgur\.gg$/.test(new URL(finalUrl).hostname)) {
      headers["Referer"] = "https://imgur.gg/";
    }

    const upstream = await fetchWithTimeout(finalUrl, { headers });
    
    // Vérifier la taille du fichier
    const contentLength = upstream.headers.get('content-length');
    if (contentLength && parseInt(contentLength) > MAX_FILE_SIZE) {
      return res.status(413).send("File too large");
    }

    // En-têtes ESSENTIELS pour la barre de progression
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Content-Length,Content-Range");
    res.setHeader("Accept-Ranges", "bytes");
    
    // Copier les headers importants
    const passthroughHeaders = [
      "content-type", "content-length", "content-range", 
      "accept-ranges", "content-disposition", "cache-control"
    ];

    passthroughHeaders.forEach(header => {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    });

    // Déterminer le Content-Type si manquant
    if (!upstream.headers.get("content-type")) {
      const m = finalUrl.match(/\.([a-z0-9]+)(?:[?#]|$)/i);
      if (m) {
        const ext = m[1].toLowerCase();
        const mime = {
          mp3: "audio/mpeg",
          m4a: "audio/mp4",
          aac: "audio/aac",
          wav: "audio/wav",
          flac: "audio/flac",
          ogg: "audio/ogg",
          opus: "audio/ogg",
          webm: "audio/webm"
        }[ext];
        if (mime) res.setHeader("Content-Type", mime);
      }
    }

    // Gérer les réponses partielles (206)
    res.status(upstream.status);
    
    if (!upstream.body) {
      return res.status(502).send("Upstream response has no body");
    }

    // Streamer la réponse
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.pipe(res);
    
    nodeStream.on("error", (err) => {
      console.error("Stream error:", err);
      if (!res.headersSent) {
        res.status(500).send("Stream error");
      }
    });

  } catch (error) {
    console.error("[proxy] Error:", error);
    const status = error.name === "AbortError" ? 504 : 500;
    res.status(status).send(error.message || "Proxy error");
  }
});

app.listen(PORT, () => console.log(`
╔══════════════════════════════════════╗
║   Audio Proxy Server is running!     ║
║                                      ║
║   Local: http://localhost:${PORT}      ║
║                                      ║
║   Endpoints:                         ║
║   • /resolve?url={url}               ║
║   • /proxy?url={url}                 ║
║   • /ping                            ║
╚══════════════════════════════════════╝
`));