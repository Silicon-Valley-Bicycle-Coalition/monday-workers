/**
 * dashboard-feed → Google Sheet. Paste into the Sheet's Extensions → Apps Script editor
 * (README "Google Sheet"). Pulls https://dashboard-feed.bikesiliconvalley.org/v1/monthly.csv
 * every morning into the `feed` tab, which the staff Data Studio dashboard reads.
 *
 * Script Properties (Project Settings → Script Properties), never in this file:
 *   FEED_URL    https://dashboard-feed.bikesiliconvalley.org/v1/monthly.csv
 *   FEED_TOKEN  the Worker's FEED_TOKEN secret
 *
 * Run setup() once by hand to grant access and create the daily trigger. A failed pull throws,
 * so Apps Script emails the trigger's owner, and the tab keeps its last good data.
 */

var FEED_SHEET = 'feed';
var INFO_SHEET = 'feed_info';

function pullFeed() {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('FEED_URL');
  var token = props.getProperty('FEED_TOKEN');
  if (!url || !token) throw new Error('Set FEED_URL and FEED_TOKEN in Script Properties');

  var response = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true,
    followRedirects: false,
  });
  var status = response.getResponseCode();
  // Status only: the body of an error is not worth an email, and never holds data.
  if (status !== 200) throw new Error('dashboard-feed answered HTTP ' + status);

  var rows = Utilities.parseCsv(response.getContentText());
  if (rows.length < 2 || rows[0].join(',') !== 'month,section,metric,breakdown,value') {
    throw new Error('dashboard-feed: unexpected CSV, kept the previous data');
  }
  // value: a number, or blank where the Worker withheld a small dollar total.
  for (var i = 1; i < rows.length; i++) {
    rows[i][4] = rows[i][4] === '' ? '' : Number(rows[i][4]);
  }

  var book = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = book.getSheetByName(FEED_SHEET) || book.insertSheet(FEED_SHEET);
  sheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
  var extra = sheet.getLastRow() - rows.length;
  if (extra > 0) sheet.getRange(rows.length + 1, 1, extra, rows[0].length).clearContent();

  var info = book.getSheetByName(INFO_SHEET) || book.insertSheet(INFO_SHEET);
  var headers = response.getHeaders();
  info.getRange(1, 1, 3, 2).setValues([
    ['generated_at', headers['X-Generated-At'] || headers['x-generated-at'] || ''],
    ['pulled_at', new Date().toISOString()],
    ['rows', rows.length - 1],
  ]);
}

function setup() {
  var existing = ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === 'pullFeed';
  });
  if (existing.length === 0) {
    // 08:00 in the script's time zone (set it to America/Los_Angeles in Project Settings),
    // after the Worker's 13:30 UTC run.
    ScriptApp.newTrigger('pullFeed').timeBased().everyDays(1).atHour(8).create();
  }
  pullFeed();
}
