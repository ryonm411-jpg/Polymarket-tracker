import axios from "axios";
import bodyParser from "body-parser";
import express from "express";
import dotenv from "dotenv";

import WALLETS from "./wallet.js";

dotenv.config();

const port = parseInt(process.env.PORT || "3000", 10);
const app = express();

app.use(express.static("public"));
app.use(bodyParser.urlencoded({ extended: true }));

const DATA_API = "https://data-api.polymarket.com";
const DUST_FILTER_USD = parseFloat(process.env.DUST_FILTER_USD || "10");
const BACKGROUND_FETCH_INTERVAL_MS = parseInt(process.env.BACKGROUND_FETCH_INTERVAL_MS || "1800000", 10);
const LIMIT = parseInt(process.env.POLYMARKET_API_LIMIT || "100", 10);
const MAX_PAGES = parseInt(process.env.POLYMARKET_API_MAX_PAGES || "5", 10);
const CONCURRENCY = parseInt(process.env.SCRAPER_CONCURRENCY || "5", 10);

let cachedConsensus = null;
let lastFetchedTime = null;
let isFetching = false;

async function refreshConsensus() {
    if (isFetching) return;
    isFetching = true;
    console.log("Background fetch started...");
    try {
        const consensus = await getConsensus();
        await checkForNewConsensus(cachedConsensus, consensus);
        cachedConsensus = consensus;
        lastFetchedTime = new Date().toISOString();
        console.log("Background fetch completed successfully.");
    } catch (err) {
        console.error("Background fetch failed:", err);
    } finally {
        isFetching = false;
    }
}

refreshConsensus();
setInterval(refreshConsensus, BACKGROUND_FETCH_INTERVAL_MS);

async function getConsensusPosition() {
    if (!cachedConsensus) return [];
    return Object.values(cachedConsensus)
        .filter(p => p.count >= 1)
        .sort((a, b) => b.count - a.count || b.totalValue - a.totalValue)
        .slice(0, 500);
}

app.get("/", async (req, res) => {
    const positions = await getConsensusPosition();
    res.render("index.ejs", {
        positions,
        lastFetchedTime,
        isFetching,
        walletCount: WALLETS.length
    });
});

app.get("/api/data", async (req, res) => {
    const positions = await getConsensusPosition();
    res.json({
        positions,
        lastFetchedTime,
        isFetching,
        walletCount: WALLETS.length
    });
});

app.post("/api/refresh", (req, res) => {
    if (isFetching) {
        return res.status(409).json({ success: false, message: "Fetch already in progress" });
    }
    refreshConsensus();
    res.json({ success: true, message: "Background fetch started" });
});

app.get("/api/test-discord", async (req, res) => {
    try {
        await sendDiscordNotification("🔔 **Test Notification**: The Polymarket Whale Tracker is connected successfully!");
        res.json({ success: true, message: "Test notification sent to Discord" });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function getWallet(walletAddress) {
    let allPositions = [];
    let offset = 0;
    let pageCount = 0;

    try {
        while (pageCount < MAX_PAGES) {
            const result = await axios.get(`${DATA_API}/positions`, {
                params: {
                    user: walletAddress,
                    limit: LIMIT,
                    offset: offset,
                },
                timeout: 8000
            });
            const data = result.data;
            if (!data || data.length == 0) break;
            allPositions.push(...data);
            if (data.length < LIMIT) break;
            offset += LIMIT;
            pageCount++;
            await sleep(100);
        }
    } catch (err) {
        console.log("Wallet failed:", walletAddress);
        console.log(err.response?.status || err.message);
    }

    return allPositions;
}

async function getConsensus() {
    const consensusData = {};

    for (let i = 0; i < WALLETS.length; i += CONCURRENCY) {
        const chunk = WALLETS.slice(i, i + CONCURRENCY);
        
        const chunkResults = await Promise.all(
            chunk.map(async (wallet) => {
                console.log("Processing wallet:", wallet);
                const positions = await getWallet(wallet) || [];
                console.log("Fetched wallet:", wallet, positions.length);
                return { wallet, positions };
            })
        );

        const now = new Date();
        for (const { wallet, positions } of chunkResults) {
            for (const position of positions) {
                if (position.endDate) {
                    const end = new Date(position.endDate);
                    end.setHours(23, 59, 59, 999);
                    if (end < now) continue;
                }
                const value = parseFloat(position.initialValue ?? "0");
                if (value < DUST_FILTER_USD) continue;

                const key = `${position.conditionId}_${position.outcome}`;

                if (!consensusData[key]) {
                    consensusData[key] = {
                        title: position.title,
                        outcome: position.outcome,
                        count: 0,
                        totalValue: 0,
                        whaleStakes: [],
                    };
                }
                consensusData[key].count += 1;
                consensusData[key].totalValue += value;
                consensusData[key].whaleStakes.push({
                    wallet: wallet.slice(0, 6) + "..." + wallet.slice(-4),
                    invested: value,
                    avgPrice: parseFloat(position.avgPrice ?? "0"),
                    curPrice: parseFloat(position.curPrice ?? "0")
                });
            }
        }

        if (i + CONCURRENCY < WALLETS.length) {
            await sleep(500);
        }
    }
    return consensusData;
}

async function sendDiscordNotification(message) {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl || webhookUrl.startsWith("YOUR_")) return;

    try {
        await axios.post(webhookUrl, { content: message });
        console.log("Notification sent successfully!");
    } catch (err) {
        console.error("Failed to send notification:", err.message);
    }
}

async function checkForNewConsensus(oldConsensus, newConsensus) {
    const safeOldConsensus = oldConsensus || {};

    for (const key in newConsensus) {
        const newMarket = newConsensus[key];
        
        if (newMarket.count >= 5) {
            const oldMarket = safeOldConsensus[key];
            const wasConsensusBefore = oldMarket && oldMarket.count >= 5;

            if (!wasConsensusBefore) {
                const whaleList = newMarket.whaleStakes.map(w => `${w.wallet} ($${Math.round(w.invested)})`).join(", ");
                const msg = `🚨 **New Whale Consensus Detected!** 🚨\n` +
                            `**Market:** ${newMarket.title}\n` +
                            `**Outcome:** ${newMarket.outcome}\n` +
                            `**Whales Involved (${newMarket.count}):** ${whaleList}\n` +
                            `**Total Value:** $${Math.round(newMarket.totalValue).toLocaleString()}`;
                
                await sendDiscordNotification(msg);
                await sleep(1000);
            }
        }
    }
}

app.listen(port, () => {
    console.log(`Server running on port: ${port}`);
});