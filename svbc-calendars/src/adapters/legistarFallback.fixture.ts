// Fixtures for the pages that stand in for Legistar (GH#310). These are NOT raw captures: on
// 2026-12-17 the pages answered from a cloud browser, but the session that wrote these could only
// read each page's rendered structure, not its HTML source. The elements, their order, the dates,
// times, places and links are the live pages' own; class names and white space are made up.
// Replace them with real captures (curl the page) when someone has a network that can.

/** https://www.bart.gov/about/bod/advisory/bicycle?year=2026, the "Meeting Notices, Agenda and Minutes" table. */
export const BART_2026_PAGE = `<html><body><main>
<h2>Meeting Notices, Agenda and Minutes</h2>
<table class="views-table cols-3">
  <thead>
    <tr>
      <th scope="col">Date</th>
      <th scope="col">Meeting</th>
      <th scope="col">Items</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td class="views-field views-field-field-date"><time>12.07.26</time></td>
      <td class="views-field">Bicycle Task Force</td>
      <td class="views-field"><a href="https://www.bart.gov/sites/default/files/2026-12/%5BBBATF%20Agenda%2012-07-2026%5D_with%20attachments.pdf">Agenda</a></td>
    </tr>
    <tr>
      <td class="views-field views-field-field-date"><time>10.05.26</time></td>
      <td class="views-field">Bicycle Task Force</td>
      <td class="views-field"><a href="https://www.bart.gov/sites/default/files/2026-09/%5BBBATF%20Agenda%2010-05-2026%5D%26Attachments_0.pdf">Agenda</a></td>
    </tr>
    <tr>
      <td class="views-field views-field-field-date"><time>08.03.26</time></td>
      <td class="views-field">Bicycle Task Force</td>
      <td class="views-field"><a href="https://www.bart.gov/sites/default/files/2026-07/%5BBBATF%20Agenda%2008-03-2026%5D%20%26%20Attachments.pdf">Agenda</a> <a href="https://www.bart.gov/sites/default/files/2026-11/BBATF%202026%20August%20Minutes.pdf">Minutes</a></td>
    </tr>
  </tbody>
</table>
</main></body></html>`;

/** A year page with no meetings yet: the table header only. */
export const BART_EMPTY_YEAR_PAGE = `<html><body><main>
<h2>Meeting Notices, Agenda and Minutes</h2>
<table class="views-table cols-3">
  <thead><tr><th scope="col">Date</th><th scope="col">Meeting</th><th scope="col">Items</th></tr></thead>
  <tbody></tbody>
</table>
</main></body></html>`;

/** https://www.cupertino.gov/Your-City/Commissions-and-Committees/Commissions/Bicycle-Pedestrian-Commission, sidebar. */
export const CUPERTINO_COMMISSION_PAGE = `<html><body><main>
<h1>Bicycle Pedestrian Commission</h1>
<p>Meetings are held at 7 p.m. on the third Wednesday of the month at the Quinlan Community Center Conference Room.</p>
<div class="widget">
  <h2 class="widget-title">Upcoming Meetings</h2>
  <div class="widget-content">
    <p></p>
    <div class="list-container">
      <div class="list-item-container">
        <a href="https://cupertino.legistar.com/MeetingDetail.aspx?LEGID=5405&amp;GID=341&amp;G=74359C04-A5F0-4CB2-A97A-0032996BB90E">
          <p><span class="list-item-date">January 20, 2027 7:00 PM</span></p>
          <p>10185 North Stelling Road, Quinlan Conference Room and via Teleconference</p>
        </a>
        <hr>
      </div>
      <div class="list-item-container">
        <a href="https://cupertino.legistar.com/MeetingDetail.aspx?LEGID=5507&amp;GID=341&amp;G=74359C04-A5F0-4CB2-A97A-0032996BB90E">
          <p><span class="list-item-date">January 28, 2027 7:00 PM</span></p>
          <p>10185 North Stelling Road, Quinlan Conference Room and via Teleconference</p>
        </a>
        <hr>
      </div>
      <div class="list-item-container">
        <a href="https://cupertino.legistar.com/MeetingDetail.aspx?LEGID=5413&amp;GID=341&amp;G=74359C04-A5F0-4CB2-A97A-0032996BB90E">
          <p><span class="list-item-date">February 17, 2027 7:00 PM</span></p>
          <p>10185 North Stelling Road, Quinlan Conference Room and via Teleconference</p>
        </a>
        <hr>
      </div>
    </div>
    <p></p>
    <p><a href="https://www.cupertino.gov/Meetings/Cupertino-Calendar">Cupertino Calendar</a></p>
  </div>
</div>
<div class="widget">
  <h2 class="widget-title">Related Information</h2>
  <ul><li><a href="https://cupertino.legistar.com/DepartmentDetail.aspx?ID=22794&amp;GUID=DA4EFDBB-359F-4536-B6AE-E3BED44110B2&amp;Search=">Agenda and Minutes</a></li></ul>
</div>
</main></body></html>`;
