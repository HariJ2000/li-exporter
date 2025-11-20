// server.js
const express = require("express");
// Use global fetch (Node 18+) when available. If not, dynamically import node-fetch (ESM-safe).
const xlsx = require("xlsx");
const puppeteer = require("puppeteer");

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
let fetch;
if (typeof globalThis.fetch === "function") {
    // native fetch (Node 18+ / browser)
    fetch = globalThis.fetch.bind(globalThis);
} else {
    // fallback to dynamic import of node-fetch (works when node-fetch is ESM-only)
    fetch = (...args) =>
        import("node-fetch").then((m) => (m.default || m)(...args));
}

let linkedInSession = {
    // cookieStr:'lidc="b=OB27:s=O:r=O:a=O:p=O:g=6056:u=695:x=1:i=1762164913:t=1762238126:v=2:sig=AQFQcPXf8JHaWfPSUUcHPR2WDHgMA0R8"; li_at=AQEDAShbj8sFRKbHAAABmkk2sxQAAAGabUM3FE0AiJfaE9yE7dOGIRPup6PIB6X8qrk3mC_GRqVILu0xn9Hk5fbZdOccEzRLJkT4tNvaJiEzHKNW-Xy9lSIy847xmWOUQV2Gj1TeoCChGjqaQjqdsF4q; li_rm=AQGq3f1gJLCDgQAAAZpJNrNY_-m49galvdcCCtiFtZuM_3B9YzNVxX-11zjOj6-FUUWYPlcb9aF5YZbALDXmOM89QNa5weLu4NrslHojUbFUtTgcuzRclhN473Zv_inbFYGgZ981OUBCcZW4EyvJCLlJPa-PXEHUxPvyJtau3evAqpyMSrs-CFcZ-Wo9KRqvyHedTIBlgTv9_sfwfkP5sDfrPSl4DYlyNDNwSFT-fLfYAnCl45SvuSoW7oeQq2puzMEoUsYZQM-AAh-J-_q5AqwTAUGJLtQkqHlJMNdwgbBBKxwhRyNKDvru1Ow-CThFM4gk7PtsyS0mMsrXeQaLDQ; _gcl_au=1.1.1713460665.1762164915; bscookie="v=1&20251103101503162c3f01-7952-43ff-8343-241e2a9c0d7aAQF3S2Fjp7Tp32p0w6vAT7YdMOawrhJM"; AMCVS_14215E3D5995C57C0A495C55%40AdobeOrg=1; liap=true; aam_uuid=26205627544541785844060221734689238863; bcookie="v=2&e1661685-c468-472c-8d8e-4be6ac57388b"; JSESSIONID="ajax:3683084839511876769"; AMCV_14215E3D5995C57C0A495C55%40AdobeOrg=-637568504%7CMCIDTS%7C20396%7CMCMID%7C26349453094807615554077975495324081284%7CMCAAMLH-1762769708%7C12%7CMCAAMB-1762769708%7C6G1ynYcLPuiQxYZrsz_pkqfLG9yMXBpb2zX5dvJdYQJzPXImdj0y%7CMCOPTOUT-1762172108s%7CNONE%7CvVersion%7C5.1.1; lang=v=2&lang=en-us',
    // csrfToken:"ajax:3683084839511876769"
    cookieStr: "",
    csrfToken: "",
};

// simple form to collect credentials in user's browser
app.get("/", (req, res) => {
    res.send(`
     <html>
       <body>
         <h3>Enter LinkedIn credentials (local only)</h3>
         <form method="post" action="/collect-creds">
           <label>Email: <input name="email" type="email" required></label><br/>
           <label>Password: <input name="password" type="password" required></label><br/>
           <button type="submit">Login</button>
         </form>
       </body>
     </html>
   `);
});

// handle submitted creds, perform puppeteer login and store cookie  csrf
app.post("/collect-creds", async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password)
        return res.status(400).send("Missing email or password");
    try {
        const sess = await getLinkedInSession({ email, password });
        linkedInSession = sess;
        getLinkedInPostContent();
        return res.send(
            "Login successful — you can close this page. Session stored in server memory."
        );
    } catch (err) {
        console.error("login error", err);
        return res.status(500).send("Login failed");
    }
});

async function getLinkedInSession({ email, password }) {
    const browser = await puppeteer.launch({
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(60000);
    page.setDefaultTimeout(60000);
    await page.setUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );
    await page.goto("https://www.linkedin.com/login", {
        waitUntil: "networkidle2",
    });
    await page.type("input#username", email);
    await page.type("input#password", password);
    await page.click('button[type="submit"]');
    // wait for either navigation, li_at cookie or a known selector — poll until success or timeout
    const maxWait = 60000;
    const start = Date.now();
    let loggedIn = false;

    while (Date.now() - start < maxWait) {
        // check cookies for li_at (auth token)
        const cookies = await page.cookies();
        if (cookies.find((c) => c.name === "li_at")) {
            loggedIn = true;
            break;
        }
        // or URL changed away from /login
        const url = page.url();
        if (!url.includes("/login")) {
            loggedIn = true;
            break;
        }
        // small sleep
        await new Promise((r) => setTimeout(r, 1000));
    }

    if (!loggedIn) {
        await browser.close();
        throw new Error(
            "Login timeout: did not detect authenticated session (possible 2FA, captcha, or slow network)."
        );
    }

    // stabilization delay after login: 15 seconds
    await new Promise((r) => setTimeout(r, 3000));

    const cookies = await page.cookies();
    await browser.close();
    // console.log("cookies", cookies);

    // Build Cookie header string and extract JSESSIONID for csrf-token
    const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const jsession = cookies.find((c) => c.name === "JSESSIONID")?.value || "";
    const cleanJsession = jsession.replace(/^"|"$/g, ""); // remove surrounding quotes if present
    const csrfToken = cleanJsession
        ? cleanJsession.startsWith("ajax:")
            ? cleanJsession
            : `ajax:${cleanJsession}`
        : "";
    // console.log(
    //     "cookieStr, jsession, csrfToken => ",
    //     cookieStr,
    //     jsession,
    //     csrfToken
    // );
    return { cookieStr, csrfToken };
}

const getLinkedInSavedPosts = async (start, paginationToken) => {
    try {
        if (!linkedInSession || !linkedInSession.cookieStr) {
            throw new Error("No LinkedIn session available. Please login first.");
        }
        const { cookieStr, csrfToken } = linkedInSession;
        const query = `https://www.linkedin.com/voyager/api/graphql?variables=(start:${start}` + (start ? `,paginationToken:${paginationToken}` : ``) + `,query:(flagshipSearchIntent:SEARCH_MY_ITEMS_SAVED_POSTS))&queryId=voyagerSearchDashClusters.ef3d0937fb65bd7812e32e5a85028e79`
        // console.log("query => ", query, start, paginationToken);
        
        const response = await fetch(
            query,
            {
                headers: {
                    'Accept': 'application/vnd.linkedin.normalized+json+2.1',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
                    'Referer': 'https://www.linkedin.com/my-items/saved-jobs/',
                    'Cookie': cookieStr,
                    'csrf-token': csrfToken,
                    'x-li-lang': 'en_US',
                    'x-restli-protocol-version': '2.0.0',
                    'x-li-page-instance': 'urn:li:page:d_flagship3_myitems_savedposts;atfqPn6yRL+tOG45G1SiYw==',
                    'x-li-pem-metadata': 'Voyager - My Items=myitems-saved-posts',
                    'x-li-track': '{"clientVersion":"1.13.40368","mpVersion":"1.13.40368","osName":"web","timezoneOffset":5.5,"timezone":"Asia/Calcutta","deviceFormFactor":"DESKTOP","mpName":"voyager-web","displayDensity":1.25}',
                    'sec-fetch-site': 'same-origin',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-dest': 'empty',
                    'sec-ch-ua': '"Chromium";v="142", "Google Chrome";v="142", "Not_A Brand";v="99"',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-prefers-color-scheme': 'dark'
                }
            }
        );
        const data = await response.json();
        // console.log("data response -> ", data, data?.data?.data?.searchDashClustersByAll?.metadata);
        
        return [data, data?.data?.data?.searchDashClustersByAll?.metadata?.paginationToken, start+10];
    } catch (err) {
        console.error("error fetching saved posts:", err);
        throw err;
    }
};

const getLinkedInPostContent = async () => {
    try {
        let data, start = 0, paginationToken = null, response;
        const rows = [];
        let sn = 1;

        while (true) {
            console.log("sn ==> ", sn);
            let tempRows = []
            response = await getLinkedInSavedPosts(start, paginationToken);
            [data, paginationToken, start] = response;
            // console.log("data -> ", data, paginationToken, start);
            
            for (const post of data.included || []) {
                // console.log("post => ", post);

                // skip irrelevant entries
                if (!post.template) continue;
                let text = "";
                if (post.summary) {
                    // summary may be an object with text property or direct string
                    text =
                        typeof post.summary === "string"
                            ? post.summary
                            : post.summary.text || post.summary["text"] || "";
                } else if (post.content && post.content.text) {
                    text = post.content.text;
                }

                // try to read navigationUrl (could be string or object with url)
                let url = "";
                if (post.navigationUrl) {
                    url =
                        typeof post.navigationUrl === "string"
                            ? post.navigationUrl
                            : post.navigationUrl.url || "";
                } else if (post.navigationUrlFragment && post.navigationUrlFragment.url) {
                    url = post.navigationUrlFragment.url;
                }

                // fallback: try build from entityUrn (activity id)
                if (!url && post.entityUrn) {
                    const idMatch = String(post.entityUrn).match(/\d/);
                    if (idMatch && idMatch[0])
                        url = `https://www.linkedin.com/feed/update/urn:li:activity:${idMatch[0]}/`;
                }

                // only add rows that have at least one of the fields
                if (text || url)
                    tempRows.push({ "S No": sn++, Content: text, URL: url.split("?")[0] });
            }
            if (tempRows.length === 0) {
                // no new rows found, exit loop
                break;
            }
            rows.push(...tempRows);
        }
        console.log("final sn ==> ", sn, start, paginationToken);


        // console.log("rows => ", rows, JSON.stringify(data));

        // write to excel if we found rows
        if (rows.length) {
            const ws = xlsx.utils.json_to_sheet(rows);
            const wb = xlsx.utils.book_new();
            xlsx.utils.book_append_sheet(wb, ws, "SavedPosts");

            // set column widths: sn, summary text, url
            ws["!cols"] = [
                { wch: 6 }, // sn (approx 6 chars)
                { wch: 60 }, // summary text -> ~3 cell width (adjust if needed)
                { wch: 50 }, // url
            ];

            // set row heights: header smaller, data rows taller (~4x default)
            ws["!rows"] = [];
            ws["!rows"][0] = { hpt: 20 }; // header row height in points
            for (let i = 0; i < rows.length; i++) {
                ws["!rows"][i + 1] = { hpt: 20 }; // data rows ~4 lines tall
            }

            const outName = "linkedIn_saved_posts.xlsx";
            // writeFile overwrites by default if file exists
            xlsx.writeFile(wb, outName);
            console.log(`Wrote ${outName} (${rows.length} rows)`);
        } else {
            console.log("No saved-post rows found to write.");
        }
    } catch (err) {
        console.error("error exporting saved posts:", err);
    }
};

app.listen(3001, () => {
    console.log("Proxy running on http://localhost:3001");
});
