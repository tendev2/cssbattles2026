const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

// Set to a number (e.g. 3) to cap submissions per target, or null for all
const MAX_SUBMISSIONS_PER_TARGET = 1;
const DATASET_FILE = path.join(__dirname, 'dataset.json');
const DATA_DIR = path.join(__dirname, 'data');

const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

// ---------------------------------------------------------------------------
// Dataset building
// ---------------------------------------------------------------------------

function buildDatasetFromDayFiles(dataDir, maxPerTarget) {
  const dataset = [];

  const files = fs
    .readdirSync(dataDir)
    .filter((f) => /^submissions_results_\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort(); // chronological order

  for (const file of files) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
    } catch (err) {
      console.warn(`Skipping unparseable day file ${file}: ${err.message}`);
      continue;
    }

    if (!raw || !raw.target || !raw.date) continue;

    // Derive the local image path from the date, same convention the scraper uses
    const [year, month, day] = raw.date.split('-');
    const relImagePath = `images/${year}/${month}/${MONTHS[Number(month) - 1]}_${day}.png`;

    const submissions = (raw.submissions || []).filter(
      (s) => typeof s === 'string' && s.trim().length > 0
    );

    const selected =
      typeof maxPerTarget === 'number'
        ? submissions.slice(0, maxPerTarget)
        : submissions;

    for (const code of selected) {
      dataset.push({ image: relImagePath, colors: raw.colors || [], code });
    }
  }

  return dataset;
}

function writeDataset(datasetPath, dataset) {
  fs.writeFileSync(datasetPath, JSON.stringify(dataset, null, 2));
  console.log(`Rebuilt ${datasetPath} with ${dataset.length} entries.`);
}

// ---------------------------------------------------------------------------
// Scraper
// ---------------------------------------------------------------------------

(async () => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const dateString = yesterday.toISOString().split('T')[0];

  const browser = await chromium.launch({ headless: true });

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });

  const page = await context.newPage();

  console.log('Navigating to CSSBattle...');
  await page.goto('https://cssbattle.dev', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });

  const buttonSelector = 'a.button[href*="openTopSolutions=true"]';

  try {
    await page.waitForSelector(buttonSelector, { timeout: 10000 });
    await page.click(buttonSelector);
  } catch (error) {
    console.log('Button not found on home page, opening fallback target...');
    await page.goto(
      'https://cssbattle.dev/play/cubFEvfArqYmYhs3IHF4?openTopSolutions=true',
      {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      }
    );
  }

  console.log('Waiting for elements to load...');
  await page
    .waitForSelector('.submissions-list__item', { timeout: 20000 })
    .catch(() => {
      console.log('Submission items took long to load or are unavailable.');
    });

  // Extract page data: image URL, colors, and submissions
  const scrapedData = await page.evaluate(() => {
    // 1. Extract Target Image URL
    const imgElement = document.querySelector('img.levelpage__target');
    const targetImage = imgElement ? imgElement.src : null;

    // 2. Extract Colors
    const colorButtons = document.querySelectorAll('.colors-list__color');
    const colors = Array.from(colorButtons)
      .map((btn) => btn.textContent.trim())
      .filter((color) => color.startsWith('#'));

    // 3. Extract Submissions
    const items = document.querySelectorAll('.submissions-list__item');
    const submissions = Array.from(items)
      .map((item) => {
        const codeElement = item.querySelector('.submissions-list__code');
        if (!codeElement) return null;
        // Strip character count badge and separator (e.g., "91› ")
        return codeElement.textContent.trim().replace(/^\d+›\s*/, '');
      })
      .filter(Boolean);

    return {
      targetImage,
      colors,
      submissions,
    };
  });

  // Download the target image to images/year/month/
  if (scrapedData.targetImage) {
    const monthName = MONTHS[yesterday.getMonth()];
    const imageName = `${monthName}_${String(yesterday.getDate()).padStart(2, '0')}.png`;

    const [year, month] = dateString.split('-');
    const imageDir = path.join(__dirname, 'images', year, month);
    fs.mkdirSync(imageDir, { recursive: true });

    const imageResponse = await context.request.get(scrapedData.targetImage);
    if (imageResponse.ok()) {
      const imageBuffer = await imageResponse.body();
      const imagePath = path.join(imageDir, imageName);
      fs.writeFileSync(imagePath, imageBuffer);
      console.log(`Saved image to ${imagePath}`);
    } else {
      console.log(`Failed to download image: ${imageResponse.status()}`);
    }
  } else {
    console.log('No target image found, skipping download.');
  }

  await browser.close();

  // Construct final JSON output matching required format
  const jsonData = {
    date: dateString,
    target: scrapedData.targetImage,
    colors: scrapedData.colors,
    submissions: scrapedData.submissions,
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });

  const filePath = path.join(DATA_DIR, `submissions_results_${dateString}.json`);
  fs.writeFileSync(filePath, JSON.stringify(jsonData, null, 2));
  console.log(`Successfully saved data to ${filePath}`);

  // Rebuild dataset.json from all day files (idempotent, conflict-free).
  // If a day file for today failed to scrape (no submissions), keep yesterday's
  // day file out of the dataset rather than crashing on missing data.
  writeDataset(
    DATASET_FILE,
    buildDatasetFromDayFiles(DATA_DIR, MAX_SUBMISSIONS_PER_TARGET)
  );
})();
