import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import cors from 'cors';
import { Pinecone } from '@pinecone-database/pinecone';
import { OpenRouter } from '@openrouter/sdk';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const pdfParse = require('pdf-parse');
import mammoth from 'mammoth';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// -------------------- Configuration --------------------
const PINECONE_API_KEY = process.env.PINECONE_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const PINECONE_INDEX_NAME = process.env.PINECONE_INDEX_NAME || 'rag-index';
const EMBED_MODEL = 'openai/text-embedding-3-small';
const LLM_MODEL = process.env.LLM_MODEL || 'Gemini 2.5 Flash Lite';
const DATA_DIR = process.env.RAG_DATA_DIR || './data';
const CHUNK_SIZE = parseInt(process.env.RAG_CHUNK_SIZE || '500');
const CHUNK_OVERLAP = parseInt(process.env.RAG_CHUNK_OVERLAP || '100');
const PORT = process.env.PORT || 3000;

// Create data directory
await fs.mkdir(DATA_DIR, { recursive: true });

// Initialize clients
const pinecone = new Pinecone({ apiKey: PINECONE_API_KEY });
const openRouter = new OpenRouter({ apiKey: OPENROUTER_API_KEY });

// Setup or connect to Pinecone index
const existingIndexes = await pinecone.listIndexes();
const indexExists = existingIndexes?.indexes?.some(idx => idx.name === PINECONE_INDEX_NAME);

if (!indexExists) {
    await pinecone.createIndex({
        name: PINECONE_INDEX_NAME,
        dimension: 1536,
        metric: 'cosine',
        spec: {
            serverless: {
                cloud: 'aws',
                region: 'us-east-1'
            }
        }
    });
    console.log(`Index '${PINECONE_INDEX_NAME}' created`);
    await new Promise(resolve => setTimeout(resolve, 10000));
}

const index = pinecone.Index(PINECONE_INDEX_NAME);

// Setup Express
const app = express();
app.use(cors());
app.use(express.json());

const upload = multer({ storage: multer.memoryStorage() });

// -------------------- Helper Functions --------------------

function chunkText(text, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
    const chunks = [];
    let start = 0;
    const length = text.length;

    while (start < length) {
        const end = Math.min(start + size, length);
        const chunk = text.slice(start, end).trim();

        if (chunk) {
            chunks.push({ text: chunk, start, end });
        }

        if (end === length) break;
        start = end - overlap > start ? end - overlap : end;
    }

    return chunks;
}

async function extractText(filename, buffer) {
    const lower = filename.toLowerCase();

    try {
        // Text files
        if (lower.endsWith('.txt') || lower.endsWith('.md')) {
            return buffer.toString('utf-8');
        }

        // PDF files
        if (lower.endsWith('.pdf')) {
            const data = await pdfParse(buffer);
            return data.text;
        }

        // DOCX files
        if (lower.endsWith('.docx')) {
            const result = await mammoth.extractRawText({ buffer });
            return result.value;
        }

        // DOC files (older Word format)
        if (lower.endsWith('.doc')) {
            // Try to extract as text, may not work perfectly
            return buffer.toString('utf-8');
        }

        // CSV files
        if (lower.endsWith('.csv')) {
            return buffer.toString('utf-8');
        }

        // JSON files
        if (lower.endsWith('.json')) {
            const jsonData = JSON.parse(buffer.toString('utf-8'));
            return JSON.stringify(jsonData, null, 2);
        }

        // HTML files
        if (lower.endsWith('.html') || lower.endsWith('.htm')) {
            const html = buffer.toString('utf-8');
            // Basic HTML tag removal
            return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        }

        // Default: try to decode as text
        return buffer.toString('utf-8');
    } catch (err) {
        throw new Error(`Failed to extract text from ${filename}: ${err.message}`);
    }
}

// -------------------- API Endpoints --------------------

app.post('/upload', upload.array('files'), async (req, res) => {
    try {
        const { context } = req.body;
        const files = req.files;

        if (!files || files.length === 0) {
            return res.status(400).json({ error: 'No files uploaded' });
        }

        const contextId = context || `ctx-${uuidv4().slice(0, 8)}`;
        const contextDir = path.join(DATA_DIR, contextId);
        const filesDir = path.join(contextDir, 'files');

        await fs.mkdir(filesDir, { recursive: true });

        const metadataPath = path.join(contextDir, 'metadata.json');
        let metadata = [];

        try {
            const existing = await fs.readFile(metadataPath, 'utf-8');
            metadata = JSON.parse(existing);
        } catch (err) {
            // File doesn't exist yet
        }

        const vectors = [];

        for (const file of files) {
            // Extract text
            const text = await extractText(file.originalname, file.buffer);
            const chunks = chunkText(text);

            // Save file
            const filePath = path.join(filesDir, file.originalname);
            await fs.writeFile(filePath, file.buffer);

            // Process chunks
            for (const chunk of chunks) {
                // Generate embedding
                const embeddingResponse = await openRouter.embeddings.generate({
                    model: EMBED_MODEL,
                    input: chunk.text
                });

                const vector = embeddingResponse.data[0].embedding;
                const chunkId = uuidv4();

                const meta = {
                    id: chunkId,
                    context: contextId,
                    filename: file.originalname,
                    offset_start: chunk.start,
                    offset_end: chunk.end,
                    text: chunk.text
                };

                vectors.push({
                    id: chunkId,
                    values: vector,
                    metadata: meta
                });

                metadata.push(meta);
            }
        }

        // Upsert to Pinecone
        await index.upsert(vectors);

        // Save metadata
        await fs.writeFile(metadataPath, JSON.stringify(metadata, null, 2));

        res.json({
            context: contextId,
            chunks: vectors.length,
            files: files.length
        });

    } catch (err) {
        console.error('Upload error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/chat', async (req, res) => {
    try {
        const { context, query } = req.body;

        if (!context || !query) {
            return res.status(400).json({ error: 'Context and query required' });
        }

        // Generate query embedding
        const queryEmbedding = await openRouter.embeddings.generate({
            model: EMBED_MODEL,
            input: query
        });

        const queryVector = queryEmbedding.data[0].embedding;

        // Search Pinecone
        const results = await index.query({
            vector: queryVector,
            topK: 5,
            includeMetadata: true,
            filter: { context: { $eq: context } }
        });

        const retrievedChunks = results.matches.map(m => m.metadata.text);
        const contextBlock = retrievedChunks.join('\n\n');

        // Generate answer with LLM using fetch directly
        const prompt = `Context:
${contextBlock}

Question: ${query}

Based on the context provided above, generate a succinct answer to the question.`;

        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: LLM_MODEL,
                messages: [
                    { role: 'user', content: prompt }
                ],
                temperature: 0.4
            })
        });

        const completion = await response.json();

        // Check for errors
        if (!response.ok || completion.error) {
            console.error('OpenRouter error:', completion);
            return res.status(500).json({
                error: 'LLM API error',
                details: completion.error || completion
            });
        }

        const answer = completion.choices[0].message.content;

        res.json({
            answer,
            context: retrievedChunks
        });

    } catch (err) {
        console.error('Chat error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/contexts', async (req, res) => {
    try {
        const entries = await fs.readdir(DATA_DIR, { withFileTypes: true });
        const contexts = entries
            .filter(e => e.isDirectory())
            .map(e => e.name);

        res.json(contexts);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/context/:name/metadata', async (req, res) => {
    try {
        const { name } = req.params;
        const metadataPath = path.join(DATA_DIR, name, 'metadata.json');

        const data = await fs.readFile(metadataPath, 'utf-8');
        res.json(JSON.parse(data));
    } catch (err) {
        res.status(404).json({ error: 'Context not found' });
    }
});

app.listen(PORT, () => {
    console.log(`RAG API running on http://localhost:${PORT}`);
    console.log(`Using LLM: ${LLM_MODEL}`);
    console.log(`Using embeddings: ${EMBED_MODEL}`);
});