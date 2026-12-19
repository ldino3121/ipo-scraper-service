
const express = require('express');
const puppeteer = require('puppeteer');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;
const INVESTORGAIN_REPORT_URL = 'https://www.investorgain.com/report/ipo-gmp-live/331/';

app.use(cors());
app.use(express.json());

// Root Endpoint for Health Check
app.get('/', (req, res) => {
    res.json({ message: "Scraper Service is active 🚀", endpoints: ["/scrape-investorgain", "/scrape-groww"] });
});


// Browser Launcher Helper (Standardized Args)
async function getBrowser() {
    return await puppeteer.launch({
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--disable-gpu',
            '--single-process'
        ],
        headless: "new"
    });
}

const INVESTORGAIN_API_URL = 'https://webnodejs.investorgain.com/cloud/v2/report/data-read/331';
const INVESTORGAIN_DATA_ROWS = '#reportTable > tbody > tr:has(> td[data-label="Name"])';
const INVESTORGAIN_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const INVESTORGAIN_FIELDS = {
    gmp_raw: 'GMP',
    rating: '&#128293;Rating',
    subscription: 'Sub',
    price_raw: 'Price (₹)',
    issue_size: 'IPO Size',
    lot_size: 'Lot',
    open_date: 'Open',
    close_date: 'Close',
    allotment_date: 'BoA Dt',
    listing_date: 'Listing',
};

function investorGainText(value) {
    const entities = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' };
    return String(value ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (entity, encoded) => {
            const key = encoded.toLowerCase();
            if (key[0] !== '#') return entities[key] ?? entity;
            const hex = key[1] === 'x';
            const point = parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
            return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
        })
        .trim();
}

function mapInvestorGainReport(report, now) {
    const rows = report?.reportTableData;
    const requiredFields = Object.values(INVESTORGAIN_FIELDS).filter(field => field !== 'GMP');
    const asOf = String(report?.currentTime ?? '');
    const reportAge = now.getTime() - Date.parse(asOf.replace(' ', 'T') + '+05:30');
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(asOf)
        || !Number.isFinite(reportAge) || reportAge < -300000 || reportAge > 7200000) {
        throw new Error('InvestorGain JSON report timestamp is missing or out of range');
    }
    const expectedRows = Math.min(Number(report.totalRecords), Number(report.fldpage_size));
    if (!Array.isArray(rows) || !rows.length || rows.length !== expectedRows) {
        throw new Error('InvestorGain JSON report is empty or incomplete');
    }

    const ids = new Set();
    return rows.map(row => {
        const id = String(row?.['~id'] ?? '');
        const detailPath = String(row?.['~urlrewrite_folder_name'] ?? '');
        const status = String(row?.['~ipo_status1'] ?? '').charAt(0).toUpperCase();
        const category = String(row?.['~IPO_Category'] ?? '').toUpperCase();
        const anchor = String(row?.Name ?? '').match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
        const name = investorGainText(anchor?.[1]) || investorGainText(row?.['~ipo_name']);
        if (!/^\d+$/.test(id) || ids.has(id) || !/^\/gmp\/[^/?#]+\/\d+\/$/.test(detailPath)
            || !detailPath.endsWith('/' + id + '/') || !name || !/^[UOCL]$/.test(status)
            || !/^(IPO|SME)$/.test(category) || requiredFields.some(field => !Object.hasOwn(row, field))) {
            throw new Error('InvestorGain JSON report has an invalid or unrecognized IPO row');
        }
        ids.add(id);
        const item = {
            ipo_name: name,
            listing_raw: investorGainText(String(row.Name ?? '').replace(/(<\/span>)\s*(<span\b)/gi, '$1 $2')),
            detail_url: new URL(detailPath, INVESTORGAIN_REPORT_URL).href,
            type: category === 'SME' ? 'SME' : 'Mainboard',
            status_code: status,
        };
        for (const [key, field] of Object.entries(INVESTORGAIN_FIELDS)) {
            item[key] = Object.hasOwn(row, field) ? investorGainText(row[field]) : null;
        }
        return item;
    });
}

async function scrapeInvestorGainJson() {
    const now = new Date();
    const dateParts = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: 'numeric',
    }).formatToParts(now);
    const year = Number(dateParts.find(part => part.type === 'year').value);
    const month = Number(dateParts.find(part => part.type === 'month').value);
    const fiscalStart = month >= 4 ? year : year - 1;
    const fiscalYear = fiscalStart + '-' + String(fiscalStart + 1).slice(-2);
    const url = [INVESTORGAIN_API_URL, '1', month, year, fiscalYear, '0', 'all?search='].join('/');
    const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('InvestorGain JSON returned HTTP ' + response.status);
    return mapInvestorGainReport(await response.json(), new Date());
}

function readInvestorGainTable(selector, fields) {
    const rows = Array.from(document.querySelectorAll(selector));
    if (!rows.length) return false;

    const tableText = cell => cell.innerText?.trim() || cell.textContent?.trim() || '';
    const items = rows.map(row => {
        const cells = new Map();
        for (const cell of row.cells) {
            const label = cell.getAttribute('data-label')?.trim();
            if (!label) continue;
            if (cells.has(label)) return null;
            cells.set(label, cell);
        }
        if (Object.values(fields).some(label => label !== 'GMP' && !cells.has(label))) return null;

        const nameCell = cells.get('Name');
        const anchor = nameCell.querySelector('a[href]');
        const name = anchor && tableText(anchor);
        const detailUrl = anchor?.href;
        const labels = Array.from(nameCell.querySelectorAll('span'), tableText);
        const market = labels.find(label => /^(?:IPO|(?:(?:NSE|BSE)\s+)?SME)$/i.test(label));
        const status = labels.find(label => /^[UOCL]$/i.test(label) || /^L@/i.test(label));
        if (!name || !/^https:\/\/www\.investorgain\.com\/gmp\/[^/?#]+\/\d+\/$/.test(detailUrl ?? '')
            || !market || !status) return null;

        const item = {
            ipo_name: name,
            listing_raw: tableText(nameCell),
            detail_url: detailUrl,
            type: /\bSME\b/i.test(market) ? 'SME' : 'Mainboard',
            status_code: status.charAt(0).toUpperCase(),
        };
        for (const [key, label] of Object.entries(fields)) {
            item[key] = cells.has(label) ? tableText(cells.get(label)) : null;
        }
        return item;
    });
    return items.every(Boolean) ? items : false;
}

async function scrapeInvestorGainBrowser() {
    const browser = await getBrowser();
    try {
        const page = await browser.newPage();
        await page.setRequestInterception(true);
        page.on('request', request => {
            const resourceType = request.resourceType();
            const url = request.url().toLowerCase();
            if (['image', 'stylesheet', 'font', 'media'].includes(resourceType)
                || /googleads|doubleclick|analytics|facebook|twitter/.test(url)) {
                return request.abort();
            }
            return request.continue();
        });
        await page.setUserAgent(INVESTORGAIN_USER_AGENT);
        const response = await page.goto(INVESTORGAIN_REPORT_URL, {
            waitUntil: 'domcontentloaded',
            timeout: 22000,
        });
        if (!response?.ok()) {
            throw new Error('InvestorGain report returned HTTP ' + (response?.status() ?? 'unknown'));
        }

        try {
            const rows = await page.waitForFunction(readInvestorGainTable, { timeout: 18000 }, INVESTORGAIN_DATA_ROWS, INVESTORGAIN_FIELDS);
            return await rows.jsonValue();
        } catch (error) {
            const counts = await page.evaluate(selector => {
                const rows = Array.from(document.querySelectorAll(selector));
                return {
                    matching: rows.length,
                    named: rows.filter(row => {
                        const anchor = row.querySelector('td[data-label="Name"] a[href]');
                        return anchor?.innerText?.trim() || anchor?.textContent?.trim();
                    }).length,
                };
            }, INVESTORGAIN_DATA_ROWS).catch(() => null);
            console.warn('InvestorGain browser extraction failed:', counts, error.message);
            throw error;
        }
    } finally {
        await browser.close();
    }
}

// 1. Scrape InvestorGain
app.get('/scrape-investorgain', async (req, res) => {
    let source = 'json';
    try {
        let items;
        try {
            items = await scrapeInvestorGainJson();
        } catch (error) {
            console.warn('InvestorGain JSON unavailable; using browser:', error.message);
            source = 'browser';
            items = await scrapeInvestorGainBrowser();
        }
        const uniqueData = Array.from(new Map(items.map(item => [item.ipo_name, item])).values());
        const listedCount = uniqueData.filter(item => item.status_code === 'L').length;
        console.log('InvestorGain scrape complete: source=%s rows=%s listed=%s', source, uniqueData.length, listedCount);
        res.json({
            success: true,
            count: uniqueData.length,
            diagnostics: { source, all_count: items.length, listed_count: listedCount },
            data: uniqueData,
        });
    } catch (error) {
        console.error('InvestorGain scrape failed:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Debug Endpoint for Investorgain All Tab
app.get('/debug-investorgain', async (req, res) => {
    let browser = null;
    try {
        browser = await getBrowser();
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
        await page.goto(INVESTORGAIN_REPORT_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForSelector('#reportTable tbody tr', { timeout: 30000 });
        
        const debugData = await page.evaluate(() => {
            const table = document.querySelector('#reportTable');
            const rows = document.querySelectorAll('#reportTable tbody tr');
            return {
                html: table ? table.outerHTML.substring(0, 5000) : 'No table',
                rowCount: rows.length,
                firstRowHtml: rows.length > 0 ? rows[0].outerHTML : 'No rows',
                firstRowCellCount: rows.length > 0 ? rows[0].querySelectorAll('td').length : 0
            };
        });
        
        res.json({ success: true, debug: debugData });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    } finally {
        if (browser) await browser.close();
    }
});

// 2. Scrape Groww Allotment (for Registrar)
app.get('/scrape-groww', async (req, res) => {
    console.log("Starting Groww Scrape...");
    let browser = null;
    try {
        browser = await getBrowser();
        const page = await browser.newPage();

        // OPTIMIZATION: Block heavy resources & Ads
        // FIX: Do NOT block 'script' — Groww is a React SPA, needs JS to render content
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            const type = req.resourceType();
            const url = req.url().toLowerCase();

            // Block Resource Types (Keep scripts enabled for SPA rendering!)
            if (['image', 'font', 'media'].includes(type) ||
                // Block Ad Domains
                url.includes('googleads') ||
                url.includes('doubleclick') ||
                url.includes('analytics') ||
                url.includes('facebook') ||
                url.includes('twitter')) {
                req.abort();
            } else {
                req.continue();
            }
        });


        await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');


        // Known registrar domains for filtering real registrar links
        const REGISTRAR_DOMAINS = [
            'kfintech.com', 'linkintime.co.in', 'bigshareonline.com',
            'skylinerta.com', 'purvashare.com', 'maashitla.com',
            'cameoindia.com', 'masserv.com', 'mpms.mufg.com',
            'integratedregistry.in', 'ankitonline.com', 'nsdl.co.in'
        ];

        // Helper to scrape allotment page (multi-strategy)
        const scrapeAllotmentPage = async () => {
            try {
                // Wait for React to render content (networkidle2 = 2 or fewer inflight requests)
                await page.waitForFunction(() => {
                    // Look for any external registrar link as a signal that content has loaded
                    const links = document.querySelectorAll('a[href]');
                    return Array.from(links).some(a => 
                        a.href.includes('kfintech') || 
                        a.href.includes('bigshareonline') || 
                        a.href.includes('linkintime') ||
                        a.href.includes('maashitla') ||
                        a.href.includes('mufg.com') ||
                        a.href.includes('skylinerta') ||
                        a.href.includes('purvashare')
                    );
                }, { timeout: 30000 });

                // Scroll down to load lazy content
                await page.evaluate(async () => {
                    await new Promise((resolve) => {
                        let totalHeight = 0;
                        const distance = 400;
                        const timer = setInterval(() => {
                            window.scrollBy(0, distance);
                            totalHeight += distance;
                            if (totalHeight >= document.body.scrollHeight) {
                                clearInterval(timer);
                                resolve();
                            }
                        }, 200);
                        // Safety timeout
                        setTimeout(() => { clearInterval(timer); resolve(); }, 8000);
                    });
                });

                // Small wait after scrolling for lazy content to render
                await new Promise(r => setTimeout(r, 2000));

                // Extract data using multiple strategies
                return await page.evaluate((registrarDomains) => {
                    const results = [];
                    const seen = new Set();

                    // Strategy 1: Try table-based layout (table tbody tr)
                    // BUGFIX: Groww renders IPO rows as DIV cards, not always <table>.
                    // Old code pushed {ipo_name: name, registrar_link: null} for every
                    // table row even when no registrar link was in that row, and the
                    // `if (results.length === 0)` guard then SKIPPED the working
                    // Strategy 2 entirely -> /scrape-groww returned rows with null
                    // links, which the edge function wrote over good DB values.
                    // Now: only keep rows that actually contain a registrar link;
                    // otherwise fall through to Strategy 2.
                    const tableRows = document.querySelectorAll('table tbody tr');
                    if (tableRows.length > 0) {
                        tableRows.forEach(tr => {
                            const cells = tr.querySelectorAll('td');
                            if (cells.length < 2) return;
                            const name = cells[0].innerText.trim();
                            // Find registrar link in any cell
                            const links = tr.querySelectorAll('a[href]');
                            let regLink = null;
                            links.forEach(a => {
                                const href = a.href.toLowerCase();
                                if (registrarDomains.some(d => href.includes(d))) {
                                    regLink = a.href;
                                }
                            });
                            if (name && regLink && !seen.has(name)) {
                                seen.add(name);
                                results.push({ ipo_name: name, registrar_link: regLink });
                            }
                        });
                    }

                    // Strategy 2: find all registrar links and extract parent context
                    // Runs whenever Strategy 1 produced nothing useful (not only when
                    // there are zero <table> rows).
                    if (results.length === 0) {
                        const allLinks = document.querySelectorAll('a[href]');
                        allLinks.forEach(a => {
                            const href = a.href.toLowerCase();
                            const isRegistrar = registrarDomains.some(d => href.includes(d));
                            if (!isRegistrar) return;

                            // Walk up DOM to find the IPO row container
                            let container = a.parentElement;
                            for (let i = 0; i < 6; i++) {
                                if (!container) break;
                                // Look for a container that has substantial text (IPO name)
                                const text = container.innerText || '';
                                // Check if this container looks like an IPO row (has name + check link text)
                                if (text.length > 10 && text.length < 500) {
                                    // Extract just the IPO name (first line or first meaningful text)
                                    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 2);
                                    // The IPO name is typically the first line that isn't "Check" or a status
                                    let ipoName = null;
                                    for (const line of lines) {
                                        if (line.toLowerCase() === 'check' || 
                                            line.toLowerCase() === 'check allotment' ||
                                            line.toLowerCase() === 'check status' ||
                                            line.match(/^(open|closed|upcoming|listed|allotment)$/i)) continue;
                                        ipoName = line;
                                        break;
                                    }
                                    if (ipoName && !seen.has(ipoName)) {
                                        seen.add(ipoName);
                                        results.push({ ipo_name: ipoName, registrar_link: a.href });
                                    }
                                    break;
                                }
                                container = container.parentElement;
                            }
                        });
                    }

                    return results;
                }, REGISTRAR_DOMAINS);

            } catch (e) {
                console.log("Allotment page scrape error:", e.message);
                return [];
            }
        };

        // FIX: Visit ALLOTMENT page (registrar links moved from /ipo/closed to /ipo/allotment)
        console.log("Visiting Groww Allotment page...");
        await page.goto('https://groww.in/ipo/allotment', { waitUntil: 'networkidle2', timeout: 60000 });

        const data = await scrapeAllotmentPage();
        console.log(`Groww Scrape Complete: ${data.length} IPOs with registrar links found.`);
        // Return raw data (no need to dedup if single source)
        res.json({ success: true, count: data.length, data });

    } catch (error) {
        console.error("Groww Error:", error);
        res.status(500).json({ success: false, error: error.message });

    } finally {
        if (browser) await browser.close();
    }
});

app.listen(PORT, () => {
    console.log(`Scraper Service running on port ${PORT}`);
});
