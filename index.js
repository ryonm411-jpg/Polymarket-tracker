import axios from "axios";
import WALLETS from "./wallet.js";
import express from "express";
import bodyParser from "body-parser";

const port = 3000;
const app = express();

app.use(express.static("public"));
app.use(bodyParser.urlencoded({ extended: true }));
app.set("view engine", "ejs");

const DATA_API = "https://data-api.polymarket.com";
const DUST_FILTER_USD = 10;

let cachedConsensus = null;
let lastFetchedTime = null;
let isFetching = false;

// ─── Background Fetch Logic ───────────────────────────────────────────────────

async function refreshConsensus() {
    if (isFetching) return;
    isFetching = true;
    console.log("Background fetch started...");
    try {
        const consensus = await BuildConsensus();
        cachedConsensus = consensus;
        lastFetchedTime = new Date().toISOString();
        console.log("Background fetch completed successfully.");
    } catch (err) {
        console.error("Background fetch failed:", err);
    } finally {
        isFetching = false;
    }
}

// Kick off background fetch on startup
refreshConsensus();

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getConsensusPositions() {
    if (!cachedConsensus) return [];
    return Object.values(cachedConsensus)
        .filter(p => p.count >= 1)
        .sort((a, b) => b.count - a.count || b.totalValue - a.totalValue)
        .slice(0, 500);
}

// ─── Routes ───────────────────────────────────────────────────────────────────

app.get("/", (req, res) => {
    const positions = getConsensusPositions();
    res.render("index", { positions, lastFetchedTime, isFetching, walletCount: WALLETS.length });
});

app.get("/api/data", (req, res) => {
    const positions = getConsensusPositions();
    res.json({ positions, lastFetchedTime, isFetching, walletCount: WALLETS.length });
});

app.post("/api/refresh", (req, res) => {
    if (isFetching) {
        return res.status(409).json({ success: false, message: "Fetch already in progress" });
    }
    refreshConsensus();
    res.json({ success: true, message: "Background fetch started" });
});

// ─── Polymarket API Helpers ───────────────────────────────────────────────────

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function GetWallet(walletAddress) {
    const allPositions = [];
    const LIMIT = 100;
    let offset = 0;

    try {
        while (true) {
            const result = await axios.get(`${DATA_API}/positions`, {
                params: { user: walletAddress, limit: LIMIT, offset }
            });
            const data = result.data;
            if (!data || data.length === 0) break;
            allPositions.push(...data);
            if (data.length < LIMIT) break;
            offset += LIMIT;
            await sleep(500);
        }
    } catch (err) {
        console.log("Wallet failed:", walletAddress);
        console.log(err.response?.status || err.message);
    }

    return allPositions;
}

async function BuildConsensus() {
    const consensus = {};
    for (let i = 0; i < WALLETS.length; i++) {
        const wallet = WALLETS[i];
        console.log("Processing wallet:", wallet);
        const positions = await GetWallet(wallet) || [];
        console.log("Fetched:", wallet, positions.length);
        const now = new Date();
        for (const position of positions) {
            if (position.endDate && new Date(position.endDate) < now) {
                continue;
            }
            const value = parseFloat(position.initialValue ?? "0");
            if (value < DUST_FILTER_USD) continue;
            const key = `${position.conditionId}_${position.outcome}`;

            if (!consensus[key]) {
                consensus[key] = {
                    title: position.title,
                    outcome: position.outcome,
                    count: 0,
                    totalValue: 0,
                    whaleStakes: [],
                };
            }

            consensus[key].count += 1;
            consensus[key].totalValue += value;
            consensus[key].whaleStakes.push({
                wallet: wallet.slice(0, 6) + "..." + wallet.slice(-4),
                invested: value,
                avgPrice: parseFloat(position.avgPrice ?? "0"),
                curPrice: parseFloat(position.curPrice ?? "0")
            });
        }
        if (i < WALLETS.length - 1) {
            await sleep(800);
        }
    }
    return consensus;
}

// ─── Start Server ─────────────────────────────────────────────────────────────

app.listen(port, () => {
    console.log(`Server running on port: ${port}`);
});
