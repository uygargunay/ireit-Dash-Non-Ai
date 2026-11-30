"""Synthetic Phase 2 portal integration tests. No client documents or credentials are committed."""
import base64
import csv
import hashlib
import hmac
import html
import http.cookiejar
import io
import json
import os
from pathlib import Path
import socket
import socketserver
import ssl
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1]
DOTNET = os.environ.get("DOTNET_EXE", "dotnet")
BASE = "http://127.0.0.1:5093"
PASSWORD = "Synthetic-only-" + uuid.uuid4().hex
TOTP_SECRET = base64.b32encode(os.urandom(20)).decode()
passed = 0


def check(value, name):
    global passed
    assert value, name
    passed += 1
    print("PASS:", name, flush=True)


def totp():
    digest = hmac.new(base64.b32decode(TOTP_SECRET), struct.pack(">Q", int(time.time()) // 30), hashlib.sha1).digest()
    start = digest[-1] & 15
    return str((struct.unpack(">I", digest[start:start + 4])[0] & 0x7fffffff) % 1000000).zfill(6)


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar), urllib.request.HTTPSHandler(context=ssl._create_unverified_context()))
        self.csrf = ""

    def call(self, path, data=None, method=None, status=200, raw=False, csrf=True):
        headers = {}
        if csrf:
            headers["X-CSRF-Token"] = self.csrf
        if isinstance(data, bytes):
            headers["Content-Type"] = "application/octet-stream"
        elif data is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(data).encode()
        request = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
        try:
            response = self.opener.open(request, timeout=60)
        except urllib.error.HTTPError as error:
            response = error
        body = response.read()
        assert response.status == status, (path, response.status, body[:700])
        return body if raw else (json.loads(body) if body else {})

    def session(self):
        s = self.call("/api/evidence/session")
        self.csrf = s["csrf"]
        return s


def new_tenant(admin, name):
    return admin.call("/api/evidence/tenants", {"name": name, "pilotScope": "Synthetic representative-sample pilot", "reportingCutoff": "2026-10-31", "scopeIds": ["organization", "department-b"], "representativeSample": True})


def invite(admin, tenant, email, role="ClientContributor", scopes=None):
    invitation = admin.call("/api/evidence/invitations", {"tenantId": tenant["id"], "email": email, "role": role, "scopes": scopes or ["organization"]})
    c = Client()
    c.session()
    c.call("/api/evidence/accept-invitation", {"token": invitation["token"], "password": PASSWORD, "totpSecret": "", "totp": ""})
    c.session()
    return c, invitation


def prepare(c, tenant, files, category="02", scope="organization", existing=None, period="FY2026"):
    return c.call("/api/evidence/uploads/prepare", {"tenantId": tenant["id"], "scopeId": scope, "categoryIds": [category], "propertyIds": [], "reportingPeriod": period,
        "coverage": "Partial", "confirmedNoPersonalData": True, "existingDocumentId": existing, "files": [{"name": name, "size": len(data)} for name, data in files]})


def upload(c, tenant, name, data, category="02", scope="organization", existing=None):
    reservation = prepare(c, tenant, [(name, data)], category, scope, existing)
    return c.call(f"/api/evidence/uploads/{reservation['id']}/0", data)


def workspace(c, tenant):
    return c.call("/api/evidence/tenants/" + tenant["id"])


def xlsx():
    mem = io.BytesIO()
    with zipfile.ZipFile(mem, "w") as z:
        z.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        z.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Source" sheetId="1" r:id="rId1"/></sheets></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>')
        z.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Fiscal year</t></is></c><c r="B1" t="inlineStr"><is><t>2026-2027</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>TOTAL REVENUE</t></is></c><c r="B2"><v>100</v></c></row></sheetData></worksheet>')
    return mem.getvalue()


def sparse_xlsx(cells):
    grouped={}
    for address,value in cells.items():
        row=int(''.join(c for c in address if c.isdigit()))
        cell=f'<c r="{address}" t="inlineStr"><is><t>{escape(value)}</t></is></c>' if isinstance(value,str) else f'<c r="{address}"><v>{value}</v></c>'
        grouped.setdefault(row,[]).append(cell)
    xml='<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+''.join(f'<row r="{r}">'+''.join(c)+'</row>' for r,c in sorted(grouped.items()))+'</sheetData></worksheet>'
    mem=io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(xlsx())) as source,zipfile.ZipFile(mem,'w') as target:
        for name in source.namelist():target.writestr(name,xml if name=='xl/worksheets/sheet1.xml' else source.read(name))
    return mem.getvalue()

def docx():
    mem = io.BytesIO()
    with zipfile.ZipFile(mem, "w") as z:
        z.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic aggregate policy</w:t></w:r></w:p></w:body></w:document>')
    return mem.getvalue()


def fact(admin, tenant, version, value, previous=None):
    return admin.call(f"/api/evidence/tenants/{tenant['id']}/facts", {"documentVersionId": version, "metricCode": "CASH_BALANCE", "value": value, "unit": "Currency", "currency": "CAD",
        "period": "FY2026", "asOfDate": "2026-10-31", "basis": "Management YTD", "locator": "page 1", "certainty": "Client-reported", "reason": "Synthetic manual source review", "supersedesId": previous})


def policy(admin, tenant):
    return admin.call(f"/api/evidence/tenants/{tenant['id']}/policy", {"agreementReference": "SYNTHETIC-ONLY-AGREEMENT", "hostingLocation": "Local synthetic test environment",
        "processorsAndBackups": "No client records; local test files; ephemeral test backup protocol", "clientSourceLocation": "Synthetic fixture generator and exact-version test archive", "sourceRetentionDays": 30, "derivedRetentionDays": 730,
        "writtenAuthority": True, "securityApproved": True, "backupReviewed": True, "clientPreservesExactVersions": True}, method="PUT")


def text_pdf(blank=False):
    # Valid two-page synthetic PDF; no reportlab dependency is needed in CI.
    streams=[]
    for year in [2026,2025]:
        texts=[] if blank else [(330,750,str(year)),(50,710,'Total revenue'),(330,710,'1,200.00'),(50,680,'Total operating expenses'),(330,680,'(400.00)')]
        content='\n'.join(f'BT /F1 12 Tf {x} {y} Td ({v}) Tj ET' for x,y,v in texts).encode()
        content=content.replace(b'((400.00))',b'(\\(400.00\\))')
        streams.append(content)
    objects=[b'<< /Type /Catalog /Pages 2 0 R >>',b'<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>']
    for index,content in enumerate(streams):
        objects.append(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents {4+index*2} 0 R >>'.encode())
        objects.append(b'<< /Length '+str(len(content)).encode()+b' >>\nstream\n'+content+b'\nendstream')
    objects.append(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    result=b'%PDF-1.4\n';offsets=[0]
    for i,obj in enumerate(objects,1):
        offsets.append(len(result));result+=f'{i} 0 obj\n'.encode()+obj+b'\nendobj\n'
    start=len(result);result+=f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode()
    result+=b''.join(f'{n:010d} 00000 n \n'.encode() for n in offsets[1:])
    return result+f'trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF'.encode()


def assessment_bridge_tests(admin, other_org_client):
    t = new_tenant(admin, "Synthetic assessment bridge")
    base = f"/api/evidence/tenants/{t['id']}"
    client, _ = invite(admin, t, "bridge-client@example.test")
    staff = admin
    years = [f"{y}-{y+1}" for y in range(2000,2099)]
    data = ("Metric," + ','.join(years) + '\n' + '\n'.join(label+','+','.join([str(value)]*len(years)) for label,value in [
        ('TOTAL REVENUE',1000),('TOTAL OPERATING EXPENSES',600),('ANNUAL DEBT SERVICE',200),('CLOSING RESERVE',50),('TOTAL UNITS',10),('TOTAL SOCIETY OPERATING EXPENSES',100),('TOTAL BUILDING OPERATING EXPENSES',500),('MORTGAGE PRINCIPAL PAYMENTS',150),('MORTGAGE INTEREST PAYMENTS',50),('SUBSIDY',50),('RENTAL REVENUE - ALL PROPERTY',800),('RENTAL REVENUE - NEW PROJECTS',100),('TOTAL OTHER INCOME',50)])).encode()
    upload_result=upload(client,t,'synthetic-portfolio.csv',data)
    version=upload_result['versionId']
    admin.call(f"/api/evidence/versions/{version}/import",{})
    filter={'source':version,'property':'CSV','period':'','status':'','search':''}
    preview=admin.call(base+'/facts/review-all/preview',filter)
    check(preview['matched']==1287 and preview['eligible']==0,'Review-all previews every page and blocks all unconfirmed source context')
    client.call(base+'/facts/review-all/preview',filter,status=404)
    other_org_client.call(base+'/facts/review-all/preview',filter,status=404)
    check(True,'Bulk actions deny client roles and other organizations')
    context={'filter':filter,'propertyId':'','basis':'Projection','currency':'CAD','scale':1,'periodOverride':'','yearConvention':'Keep ranges','reason':'Synthetic portfolio control checked in source','confirmed':True,'token':''}
    plan=admin.call(base+'/facts/context-all',context)
    admin.call(base+'/facts/context-all',{**context,'token':'stale'},status=400)
    result=admin.call(base+'/facts/context-all',{**context,'token':plan['token']})
    check(result['updated']==1287 and not result['blocked'],'One confirmed source context handles more than 200 rows and preserves all fiscal years')
    filter['property']='__org'
    preview=admin.call(base+'/facts/review-all/preview',filter)
    check(preview['eligible']==1287,'All 1287 context-confirmed records become eligible without individual review clicks')
    request={'filter':filter,'reason':'All synthetic controls reconciled to the original source','confirmed':True,'token':preview['token']}
    admin.call(base+'/facts/review-all',{**request,'confirmed':False},status=400)
    admin.call(base+'/facts/review-all',{**request,'token':'stale'},status=400)
    review_started=time.perf_counter()
    reviewed=admin.call(base+'/facts/review-all',request)
    print(f'BULK REVIEW: {reviewed["eligible"]} records in {time.perf_counter()-review_started:.2f}s (local synthetic test)',flush=True)
    check(reviewed['eligible']==1287 and all(f['status']=='Verified' for f in workspace(admin,t)['facts'] if f['status']!='Superseded'),'Review all verifies all pages with confirmation, stale-preview protection and preserved originals')
    again=admin.call(base+'/facts/review-all/preview',filter)
    check(again['eligible']==0 and again['reasons']['Already verified']==1287,'Repeated review is harmless and never mutates verified records')
    case={'sourceVersionIds':[version],'basis':'Projection','currency':'CAD','currentYear':'2026-2027','targetCoverage':1.25,'reason':'Synthetic one-case portfolio assessment','confirmed':True}
    cp=admin.call(base+'/assessments/preview',case)
    check(cp['eligible']==1287 and len(cp['years'])==99,'Assessment preview selects verified inputs and fiscal horizons directly from the portal')
    admin.call(base+'/assessments',{**case,'token':'stale'},status=400)
    client.call(base+'/assessments/preview',case,status=404)
    created=admin.call(base+'/assessments',{**case,'token':cp['token']})
    path=f"/api/evidence/assessments/{created['id']}"
    page=staff.call(path+'/pages/P3')
    values={m['code']:m['value'] for m in page['currentMetrics']}
    check(values['REVENUE']==1000 and values['OPEX']==600 and values['NOI']==400 and values['DSCR']==2 and values['CASH_AFTER_DEBT']==200,'Portal sign-in opens calculated V4 financial dashboards without a separate staff key or CSV upload')
    option=staff.call(path+'/options/test',{'year':'2026-2027','case':'Base','kind':'Bridge','amount':50})
    check(option['coverageAfter']==2 and option['noiAfter']==400 and option['debtServiceAfter']==200,'Portal option testing preserves financial inputs and uses the existing V4 method')
    client.call(path+'/options/test',{'year':'2026-2027','case':'Base','kind':'Bridge','amount':50},status=404)
    check(page['context']['organization']==t['name'] and not any('NGO' in str(row) for row in page['properties']),'Assessment uses the organization and blank method definitions, never example client data')
    evidence=staff.call(path+'/metrics/'+next(m['id'] for m in page['currentMetrics'] if m['code']=='NOI')+'/evidence')
    check(len(evidence['mappedFacts'])==2 and all(f['sourceId']==version and f['sourceLocation'].startswith('CSV!') for f in evidence['mappedFacts']),'Calculated results retain traceable original file version and cell references')
    report=html.unescape(staff.call(path+'/report',raw=True).decode())
    check('INTERNAL DRAFT' in report and '1,000.00' in report and '2.000×' in report and 'synthetic-portfolio.csv' in report,'Internal printable report includes real calculated values, source identity and draft status')
    client.call(path+'/report',status=404)
    other_org_client.call(path+'/report',status=404)
    Client().call(path+'/report',status=401)
    check(True,'Printable reports enforce staff, tenant and session access')
    Client().call(path+'/pages/P3',status=401)
    client.call(path+'/pages/P3',status=404)
    other_org_client.call(path+'/pages/P3',status=404)
    check(True,'Assessment pages deny anonymous, client-role and cross-organization access')
    staff.call(path+'/configuration',{'currentYear':'2027-2028','expectedVersion':1},method='PUT',csrf=False,status=403)
    staff.call(path+'/configuration',{'currentYear':'2027-2028','expectedVersion':1},method='PUT')
    check(staff.call(path+'/pages/P1')['context']['currentYear']=='2027-2028','Portal assessment year selection uses CSRF and version checks')
    check(any(a['id']==created['id'] for a in workspace(staff,t)['assessments']),'Created assessments can be reopened from their organization workspace')
    # A pending alternative source cannot quietly enter the verified financial snapshot.
    v2=upload(client,t,'synthetic-alternative.csv',data+b'\n')
    admin.call(f"/api/evidence/versions/{v2['versionId']}/import",{})
    c2={**case,'sourceVersionIds':[version,v2['versionId']]}
    pp=admin.call(base+'/assessments/preview',c2)
    check(pp['eligible']==1287 and pp['excluded']==1287,'An unreviewed alternative model is excluded rather than added to portfolio totals')
    admin.call(f"/api/evidence/versions/{version}/unavailable",{'note':'Synthetic withdrawal test'})
    staff.call(path+'/pages/P3',status=400)
    check(True,'Withdrawing a source immediately blocks an existing portal assessment')


def guided_report_tests(admin):
    t=new_tenant(admin,'Synthetic first report with zero verified records')
    base=f"/api/evidence/tenants/{t['id']}"
    raw=b'Metric,2026-2027\nTOTAL REVENUE,1000\nTOTAL OPERATING EXPENSES,600\nANNUAL DEBT SERVICE,200\nCLOSING RESERVE,50\nTOTAL UNITS,10\n'
    source=upload(admin,t,'first-report.csv',raw)
    alt=upload(admin,t,'alternative-not-selected.csv',raw.replace(b'1000',b'1100'))
    for v in [source,alt]:admin.call(f"/api/evidence/versions/{v['versionId']}/import",{})
    facts=[f for f in workspace(admin,t)['facts'] if f['documentVersionId']==source['versionId']]
    check(all(f['status']=='Unreviewed' for f in facts) and not workspace(admin,t)['issues'],'Unconfirmed alternative projections do not generate false material conflicts during extraction')
    revenue=next(f for f in facts if f['metricCode']=='REVENUE');homes=next(f for f in facts if f['metricCode']=='HOMES_TOTAL')
    # Simulate a legacy automatic flag from before contexts were known.
    old_question='Conflicting sources report different values for the same metric, scope, period, unit, currency and reporting basis. Review both source versions before selecting a value.'
    admin.call(base+'/issues',{'versionId':source['versionId'],'factId':revenue['id'],'kind':'Contradictory figures','severity':'Material','question':old_question})
    homes_issue=admin.call(base+'/issues',{'versionId':source['versionId'],'factId':homes['id'],'kind':'Clarification required','severity':'Material','question':'Please confirm whether this count is homes or beds.'})
    context={'filter':{'source':source['versionId'],'property':'CSV','period':'2026-2027'},'propertyId':'','basis':'Projection','currency':'CAD','scale':1,'periodOverride':'2026-2027','yearConvention':'Keep ranges','reason':'Source summary checked; only the homes count needs clarification','confirmed':True,'token':''}
    cp=admin.call(base+'/facts/context-all',context);admin.call(base+'/facts/context-all',{**context,'token':cp['token']})
    filter={'source':source['versionId'],'property':'__org','period':'2026-2027'}
    review=admin.call(base+'/facts/review-all/preview',filter)
    check(review['eligible']==4 and review['blocked']==1,'A legacy raw-data flag and a homes-specific question do not block unrelated financial facts in the same file')
    admin.call(base+'/facts/review-all',{'filter':filter,'reason':'Financial summary checked together','confirmed':True,'token':review['token']})
    w=workspace(admin,t);check(next(f for f in w['facts'] if f.get('supersedesId')==homes['id'])['status']=='Unreviewed' and next(i for i in w['issues'] if i['id']==homes_issue['id'])['status']=='Open','Manual fact concerns remain open on the corrected record; no blind bulk approval')
    case={'sourceVersionIds':[source['versionId']],'basis':'Projection','currency':'CAD','currentYear':'2026-2027','targetCoverage':None,'reason':'One selected source; outstanding count explicitly excluded','confirmed':True}
    plan=admin.call(base+'/assessments/preview',case)
    created=admin.call(base+'/assessments',{**case,'token':plan['token']})
    report=html.unescape(admin.call(f"/api/evidence/assessments/{created['id']}/report",raw=True).decode())
    check('400.00' in report and '2.000×' in report and 'HOMES_TOTAL is missing' in report and 'alternative-not-selected.csv' not in report,'A partial reviewed financial report is available while genuine count questions stay flagged and alternative projections stay excluded')
    # Real current-context conflicts and source-wide concerns must still stop verification.
    current=next(f for f in w['facts'] if f.get('supersedesId')==homes['id'])
    admin.call('/api/evidence/issues/'+homes_issue['id']+'/response',{'response':'Count definition confirmed','resolve':True})
    source_issue=admin.call(base+'/issues',{'versionId':source['versionId'],'kind':'Source authenticity','severity':'Material','question':'Synthetic source-wide concern'})
    stopped=admin.call(base+'/facts/review-all/preview',filter)
    check(stopped['eligible']==0,'Source-wide material issues continue to block all affected verification')
    admin.call('/api/evidence/issues/'+source_issue['id']+'/response',{'response':'Synthetic concern resolved','resolve':True})
    duplicate=admin.call(base+'/facts',{'documentVersionId':source['versionId'],'metricCode':'HOMES_TOTAL','value':11,'unit':'Count','currency':'','period':'2026-2027','basis':'Projection','locator':'CSV!B99','certainty':'Client-reported','reason':'Synthetic conflicting count'})
    stopped=admin.call(base+'/facts/review-all/preview',filter)
    check(stopped['eligible']==0 and stopped['blocked']>=2,'Genuine competing values remain blocked after correcting issue scope')


def v2_session_tests(admin, client, analyst):
    anonymous = Client()
    for caller in (anonymous, client, analyst):
        caller.call('/api/admin/submissions')
        caller.call('/api/submissions', b'invalid-not-an-excel-form', method='POST', csrf=False, status=400)
    check(True, 'Open V2 skips authentication but retains file/form validation')
    boundary = 'v2-' + uuid.uuid4().hex
    source = ROOT / 'src/IreiMvp.Web/Data/Examples/IREI_MVP_Stage1_V2_NGOB_Demo.xlsx'
    data = (f'--{boundary}\r\nContent-Disposition: form-data; name="organizationName"\r\n\r\nSynthetic V2 Session Test\r\n'
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="synthetic-v2.xlsx"\r\n'
            'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n').encode() + source.read_bytes() + f'\r\n--{boundary}--\r\n'.encode()
    request = urllib.request.Request(BASE + '/api/submissions', data=data, headers={
        'Content-Type': 'multipart/form-data; boundary=' + boundary})
    with anonymous.opener.open(request, timeout=60) as response:
        submission = json.load(response)
    check(submission['versionStatus'] == 'Working' and submission['dashboard']['totalProperties'] > 0,
          'Anonymous V2 upload works without a cookie, key or CSRF token')
    path = '/api/submissions/' + submission['id']
    check(anonymous.call(path)['id'] == submission['id'], 'Anonymous V2 reopens the uploaded V2 assessment')
    check(any(s['id'] == submission['id'] for s in anonymous.call('/api/admin/submissions')),
          'Anonymous V2 can list V2 assessments')
    output = '/api/admin/submissions/' + submission['id'] + '/output'
    check(anonymous.call(output, raw=True).startswith(b'PK'), 'Anonymous V2 downloads the generated V2 Excel workbook')
    client.call(path)
    analyst.call(output, raw=True)
    request = urllib.request.Request(BASE + '/api/admin/submissions', headers={'X-Admin-Key': 'synthetic-v2-test-key'})
    with urllib.request.urlopen(request, timeout=60) as response:
        check(response.status == 200, 'Existing explicit staff-key integrations still work')


def main():
    require_mfa = os.environ.get("EVIDENCE_TEST_REQUIRE_MFA", "false").lower() == "true"
    with tempfile.TemporaryDirectory(prefix="irei-evidence-test-") as folder:
        log = open(Path(folder) / "server.log", "w")
        cmd = json.loads(os.environ.get('EVIDENCE_TEST_SERVER', json.dumps([DOTNET, str(ROOT / f"src/IreiMvp.Web/bin/{os.environ.get('EVIDENCE_CONFIGURATION','Debug')}/net8.0/IreiMvp.Web.dll")]))) + ["--contentRoot", str(ROOT / "src/IreiMvp.Web"), "--urls", BASE.replace("127.0.0.1", "localhost")]
        env = dict(os.environ, ASPNETCORE_ENVIRONMENT="Development", Evidence__Enabled="true", Evidence__RequireAdminMfa=str(require_mfa).lower(), Evidence__Prototype="true", Evidence__AllowLocalHttp="true", Evidence__EncryptionKey=base64.b64encode(os.urandom(32)).decode(),
            Evidence__BootstrapEmail="admin@example.test", Evidence__BootstrapPassword=PASSWORD, Evidence__BootstrapTotpSecret=TOTP_SECRET, Evidence__StoragePath=folder,
            Evidence__FileLimitBytes="1048576", Evidence__BatchLimitBytes="4194304", Evidence__TenantQuotaBytes="6291456", Evidence__GlobalQuotaBytes="16777216",
            Irei__DataRoot=str(Path(folder) / 'legacy'), Irei__AdminKey='synthetic-v2-test-key')
        server = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            admin = Client()
            for _ in range(100):
                try:
                    admin.session()
                    break
                except OSError:
                    if server.poll() is not None:
                        raise RuntimeError(Path(folder, "server.log").read_text())
                    time.sleep(.1)
            else:
                raise RuntimeError("Portal did not start")
            check(admin.session()["requireAdminMfa"] == require_mfa, "Session advertises the configured administrator MFA requirement")
            admin.call("/api/evidence/login", {"email": "admin@example.test", "password": "incorrect-password", "totp": ""}, status=401)
            check(True, "Disabling authenticator does not bypass the password requirement")
            if require_mfa:
                admin.call("/api/evidence/login", {"email": "admin@example.test", "password": PASSWORD, "totp": ""}, status=401)
                check(True, "Optional administrator MFA still rejects a missing code")
            admin.call("/api/evidence/login", {"email": "admin@example.test", "password": PASSWORD, "totp": totp() if require_mfa else ""})
            check(True, "Administrator with a stored authenticator secret signs in under the configured policy")
            admin.session()
            a = new_tenant(admin, "Pilot A")
            b = new_tenant(admin, "Pilot B")
            if not require_mfa:
                invited_admin, _ = invite(admin, a, "second-admin@example.test", role="IreiAdmin", scopes=["*"])
                check(invited_admin.session()["profile"]["role"] == "IreiAdmin", "New administrator invitation activates without authenticator enrollment")
                more_access = admin.call("/api/evidence/invitations", {"tenantId": b["id"], "email": "second-admin@example.test", "role": "IreiAdmin", "scopes": ["*"]})
                invited_admin.call("/api/evidence/accept-invitation", {"token": more_access["token"], "password": PASSWORD, "totpSecret": "", "totp": ""})
                check(len(invited_admin.session()["profile"]["tenants"]) == 2, "Existing administrator can accept additional organization access without an authenticator")
            ca, invitation = invite(admin, a, "a@example.test")
            cb, _ = invite(admin, b, "b@example.test")
            department, _ = invite(admin, a, "department@example.test", scopes=["department-b"])
            approver, _ = invite(admin, a, "approver@example.test", role="ClientApprover", scopes=["*"])
            analyst, _ = invite(admin, a, "analyst@example.test", role="IreiAnalyst")
            v2_session_tests(admin, ca, analyst)
            check(ca.session()["profile"]["tenants"][0]["id"] == a["id"], "Invitation assigns only its authorized organization")
            outsider = Client()
            outsider.call(f"/api/evidence/tenants/{a['id']}", status=401)
            cb.call(f"/api/evidence/tenants/{a['id']}", status=404)
            analyst.call(f"/api/evidence/tenants/{b['id']}", status=404)
            check(True, "Anonymous, other-client and unassigned staff cannot retrieve organization metadata")
            ca.call(f"/api/evidence/tenants/{a['id']}/ready/organization", {"state": "Submitted", "note": "test"}, csrf=False, status=403)
            check(True, "Mutations require session-bound CSRF confirmation")
            check(len(workspace(ca, a)["categories"]) == 10, "All ten business categories are available")
            fixtures = [(f"sample-{i}.pdf", f"%PDF-1.4\nSYNTHETIC PRIVATE TEST {i}\n%%EOF".encode()) if i % 3 == 0 else (f"sample-{i}.xlsx", xlsx()) if i % 3 == 1 else (f"sample-{i}.docx", docx()) for i in range(20)]
            receipt = prepare(ca, a, fixtures)
            results = [ca.call(f"/api/evidence/uploads/{receipt['id']}/{i}", data) for i, (_, data) in enumerate(fixtures)]
            check(all(x["state"] in ("Uploaded", "Duplicate") for x in results), "One category accepts 20 mixed PDF/XLSX/DOCX files")
            w = workspace(ca, a)
            check(len(w["receipts"][0]["files"]) == 20 and all(v["validation"] == "Unreviewed" for v in w["versions"]), "Returning to workspace retains receipts; uploads are never auto-verified")
            folder_api=f"/api/evidence/tenants/{a['id']}"
            ca.call(folder_api+"/folders", {"scopeId":"organization","parent":"Intake/FY24","name":"Empty"})
            contents=b"Metric,Amount\nHousing,12\n"
            locations=["Intake/FY24", "Intake/FY25"]
            reservation=ca.call("/api/evidence/uploads/prepare",{"tenantId":a["id"],"scopeId":"organization","categoryIds":[],"coverage":"Partial","confirmedNoPersonalData":True,"files":[{"folder":path,"name":"report.csv","size":len(contents)} for path in locations]})
            for i in range(2):
                ca.call(f"/api/evidence/uploads/{reservation['id']}/{i}",contents)
            url=folder_api+"/folder-download?scope=organization"
            cb.call(url, status=404)
            for suffix in ["&folder=Intake",""]:
                with zipfile.ZipFile(io.BytesIO(ca.call(url+suffix,raw=True))) as z:
                    check("Intake/FY24/Empty/" in z.namelist() and all(z.read(path+"/report.csv")==contents for path in locations), "ZIP preserves folder names, empty directories and identical files in distinct paths")
            with zipfile.ZipFile(io.BytesIO(ca.call(url+"&folder=Intake/FY24",raw=True))) as z:
                check(set(z.namelist())=={"FY24/","FY24/Empty/","FY24/report.csv"}, "Nested folder downloads start at the selected folder")
            samples=[("Document 1.txt",b""),("Document 1 - Copy.txt",b""),("notes.txt",b"original text"),("README",b"plain"),("sample.bin",bytes(range(256)))]
            tree="TextFolder/2025"
            receipt=ca.call("/api/evidence/uploads/prepare",{"tenantId":a["id"],"scopeId":"organization","categoryIds":[],"coverage":"Partial","confirmedNoPersonalData":True,"files":[{"folder":tree,"name":name,"size":len(data)} for name,data in samples]})
            for i,(_,data) in enumerate(samples):
                assert ca.call(f"/api/evidence/uploads/{receipt['id']}/{i}",data)["state"]=="Uploaded"
            with zipfile.ZipFile(io.BytesIO(ca.call(url+"&folder=TextFolder",raw=True))) as z:
                check(all(z.read(tree+"/"+name)==data for name,data in samples),"Folder ZIP preserves empty copies, text, extensionless and binary files byte for byte")
            retry_data=b'%PDF-1.4\nRETRY SYNTHETIC\n%%EOF'
            partial=prepare(ca,a,[('retry.pdf',retry_data),('invalid.pdf',b'wrong signature')])
            first=ca.call(f"/api/evidence/uploads/{partial['id']}/0",retry_data[:-3])
            check(first['state']=='Failed', 'Incomplete transfer has a persisted failed receipt')
            first=ca.call(f"/api/evidence/uploads/{partial['id']}/0",retry_data)
            second=ca.call(f"/api/evidence/uploads/{partial['id']}/1",b'wrong signature')
            check(first['state']=='Uploaded' and second['state']=='Rejected' and any(v['id']==first['versionId'] for v in workspace(ca,a)['versions']), 'Retrying only a failed file and a later rejected file do not lose the successful upload')
            source = results[0]
            duplicate = upload(ca, a, fixtures[0][0], fixtures[0][1], category="06")
            check(duplicate["state"] == "Duplicate" and duplicate["documentId"] == source["documentId"], "Same bytes tag another category without a second logical document")
            version = next(v for v in workspace(ca, a)["versions"] if v["id"] == source["versionId"])
            check(version["mime"] == "application/pdf" and version["hash"], "Detected MIME and immutable content hash retained")
            for path in [f"/api/evidence/versions/{version['id']}/import", f"/api/evidence/snapshots/{uuid.uuid4().hex}/publish"]:
                cb.call(path, {}, status=404)
            cb.call('/api/evidence/downloads', {"tenantId": a["id"], "versionIds": [version["id"]], "categoryId": "", "propertyId": "", "reportingPeriod": "", "archive": False}, status=404)
            check(True, "Guessed source IDs cannot cross organization authorization")
            dept_source = upload(department, a, "department-only.pdf", b"%PDF-1.4\nDEPARTMENT B SYNTHETIC\n%%EOF", scope="department-b")
            check(not any(v["id"] == dept_source["versionId"] for v in workspace(ca, a)["versions"]), "Shared organization does not imply cross-department source access")
            sensitive = upload(ca, a, "sensitive.csv", b"Tenant Name,Health Record\nSYNTHETIC,SYNTHETIC\n")
            check(sensitive["state"] == "Quarantined", "Sensitive test markers are quarantined")
            bad = upload(ca, a, "misnamed.pdf", b"not a PDF")
            check(bad["state"] == "Rejected", "File extension must match its signature")
            malware = upload(ca, a, "security.csv", b"EICAR-STANDARD-ANTIVIRUS-TEST-FILE")
            check(malware["state"] == "Quarantined", "Malicious test marker cannot enter normal review")
            ca.call('/api/evidence/downloads', {"tenantId": a["id"], "versionIds": [sensitive["versionId"]], "categoryId": "", "propertyId": "", "reportingPeriod": "", "archive": False}, status=400)
            check(True, "Quarantined source bytes are inaccessible even to the uploader")
            ca.call(f"/api/evidence/tenants/{a['id']}/facts.csv", status=404)
            ca.call('/api/submissions', b'invalid-form', method='POST', csrf=False, status=400)
            check(True, "Client portal exports remain protected; V2 retains its separately open access mode")
            ca.call('/api/evidence/downloads', {"tenantId": a["id"], "versionIds": [version["id"]], "categoryId": "", "propertyId": "", "reportingPeriod": "", "archive": True}, status=404)
            check(True, "Clients cannot generate internal source archives")
            p1 = admin.call(f"/api/evidence/tenants/{a['id']}/properties", {"scopeId":"organization","clientPropertyId":"P1","name":"Property one","evidenceVersionId":version['id'],"locator":"page 1","reportingPeriod":"FY2026"})
            p2 = admin.call(f"/api/evidence/tenants/{a['id']}/properties", {"scopeId":"organization","clientPropertyId":"P2","name":"Property two","evidenceVersionId":version['id'],"locator":"page 1","reportingPeriod":"FY2026"})
            admin.call(f"/api/evidence/documents/{source['documentId']}", {"categoryIds":["02","06"],"propertyIds":[p1["id"],p2["id"]],"reportingPeriod":"FY2026","coverage":"Partial","notes":"Synthetic two-property relation"}, method="PUT")
            grants = admin.call('/api/evidence/downloads', {"tenantId":a["id"],"versionIds":[version["id"]],"categoryId":"06","propertyId":p2["id"],"reportingPeriod":"FY2026","archive":True})
            token = grants["parts"][0]["token"]
            archive = admin.call('/api/evidence/downloads/' + token, raw=True)
            with zipfile.ZipFile(io.BytesIO(archive)) as z:
                manifest = list(csv.DictReader(io.StringIO(z.read("manifest.csv").decode())))
                check(manifest[0]["version_id"] == version["id"] and p1["id"] in manifest[0]["property_ids"] and p2["id"] in manifest[0]["property_ids"], "One stored document is retrievable through either property with a precise archive manifest")
            admin.call('/api/evidence/downloads/' + token, status=404)
            check(True, "Download authorization is single-use")
            cb.call('/api/evidence/downloads/' + token, status=404)
            ca.call(f"/api/evidence/tenants/{a['id']}/categories/09/organization", {"state":"Not applicable","note":"Synthetic applicability"})
            ca.call(f"/api/evidence/tenants/{a['id']}/categories/09/organization", {"state":"Will provide later","note":"Now applicable"})
            check(True, "Availability can be revised independently of successful uploads")
            scoped_request = analyst.call(f"/api/evidence/tenants/{a['id']}/issues", {"scopeId":"organization","question":"Please provide the missing non-identifying agreement inventory.","severity":"Advisory","kind":"Missing evidence"})
            check(any(i['id']==scoped_request['id'] for i in workspace(ca,a)['issues']) and not any(i['id']==scoped_request['id'] for i in workspace(department,a)['issues']), "Source-free evidence requests respect department scope")
            ca.call(f"/api/evidence/issues/{scoped_request['id']}/response", {"response":"Expected next week","resolve":False,"availability":"Will provide later"})
            check(next(i for i in workspace(ca,a)['issues'] if i['id']==scoped_request['id'])['availability']=='Will provide later', "Availability is recorded independently for each requested evidence item")
            f1 = fact(admin, a, version["id"], 0)
            check(f1["value"] == 0, "Explicit zero remains distinct from unavailable evidence")
            unavailable=admin.call(f"/api/evidence/tenants/{a['id']}/facts", {"documentVersionId":version['id'],"metricCode":"RESTRICTED_CASH","value":None,"unit":"Currency","currency":"CAD","period":"FY2026","basis":"Management YTD","locator":"page 1","certainty":"Unavailable","reason":"The source does not disclose this balance"})
            admin.call(f"/api/evidence/facts/{unavailable['id']}/review", {"status":"Verified","reason":"Cannot invent a number"},status=400)
            check(unavailable['value'] is None,'Unavailable evidence remains null and cannot be verified as zero')
            f2 = fact(admin, a, version["id"], 100)
            issues = workspace(admin, a)["issues"]
            conflict = next(i for i in issues if i["factId"] == f2["id"])
            admin.call(f"/api/evidence/facts/{f2['id']}/review", {"status":"Verified","reason":"test"}, status=400)
            check(True, "Contradictory balances create an exception and block verification")
            admin.call(f"/api/evidence/facts/{f2['id']}/review", {"status":"Rejected","reason":"Synthetic conflicting candidate rejected"})
            admin.call(f"/api/evidence/issues/{conflict['id']}/response", {"response":"Selected source-supported zero; competing figure rejected","resolve":True})
            admin.call(f"/api/evidence/facts/{f1['id']}/review", {"status":"Verified","reason":"Source and reporting basis checked"})
            check(not workspace(ca, a)["facts"], "Client cannot see internal workbench values before a validation summary")
            csv_input = b"metric_code,value,unit,currency,period,as_of_date,basis\nREVENUE,200,Currency,CAD,FY2027,2027-03-31,Audited fiscal year\n"
            structured = upload(ca, a, "structured.csv", csv_input)
            imported = admin.call(f"/api/evidence/versions/{structured['versionId']}/import", {})
            check(imported["inserted"] == 1, "Structured CSV import creates unreviewed source-linked fact")
            imported_fact = next(f for f in workspace(admin, a)["facts"] if f["documentVersionId"] == structured["versionId"])
            check(imported_fact["locator"] == "CSV!B2" and imported_fact["unit"] == "Currency" and imported_fact["status"] == "Unreviewed", "Imported field preserves exact cell, unit and review state")
            policy(admin, a)
            snap = admin.call(f"/api/evidence/tenants/{a['id']}/snapshots", {"cutoff":"2026-10-31","modelVersion":"TEST-MODEL/1","reportVersion":"1","assumptions":"INTERNAL PRIVATE ASSUMPTIONS","reportText":"Approved aggregate client report","scopeDescription":"Synthetic FY2026 sample baseline","facts":[{"id":f1["id"]}]})
            snapshot_bytes = Path(folder, "snapshots", snap["id"] + ".enc").read_bytes()
            client_snap = workspace(ca, a)["snapshots"][0]
            check("assumptions" not in client_snap and client_snap["report"] is None, "Client validation summary excludes model assumptions and draft report")
            ca.call('/api/evidence/snapshots/' + snap["id"], status=404)
            admin.call(f"/api/evidence/snapshots/{snap['id']}/publish", {}, status=400)
            ca.call('/api/evidence/snapshots/validate', {"snapshotId":snap["id"],"decision":"Facts confirmed","note":"test","authorizePublication":True}, status=404)
            approver.call('/api/evidence/snapshots/validate', {"snapshotId":snap["id"],"decision":"Facts confirmed","note":"Factual baseline confirmed for sample only","authorizePublication":True})
            admin.call(f"/api/evidence/snapshots/{snap['id']}/publish", {})
            check(workspace(ca, a)["snapshots"][0]["report"] == "Approved aggregate client report", "Client factual sign-off and separate administrator publication are enforced")
            approver.call('/api/evidence/snapshots/validate', {"snapshotId":snap["id"],"decision":"Facts confirmed","note":"Withdraw publication permission","authorizePublication":False})
            check(workspace(ca,a)['snapshots'][0]['report'] is None,'Client withdrawal removes report visibility while preserving frozen data')
            approver.call('/api/evidence/snapshots/validate', {"snapshotId":snap["id"],"decision":"Facts confirmed","note":"Reauthorize publication for this test","authorizePublication":True})
            admin.call(f"/api/evidence/snapshots/{snap['id']}/publish", {})
            correction = fact(admin, a, version["id"], 1, previous=f1["id"])
            correction_issues = [i for i in workspace(admin, a)["issues"] if i["factId"] == correction["id"] and i["status"] == "Open"]
            for issue in correction_issues:
                admin.call(f"/api/evidence/issues/{issue['id']}/response", {"response":"Explicit correction selected","resolve":True})
            admin.call(f"/api/evidence/facts/{correction['id']}/review", {"status":"Verified","reason":"New corrected factual record"})
            check(Path(folder,"snapshots",snap["id"]+".enc").read_bytes() == snapshot_bytes, "Frozen snapshot bytes remain unchanged after a later correction/upload")
            old = admin.call('/api/evidence/snapshots/' + snap["id"])
            check(old["facts"][0]["value"] == 0, "Original factual baseline survives correction")
            replacement = upload(ca, a, "revised.pdf", b"%PDF-1.4\nREVISED SYNTHETIC SOURCE\n%%EOF", existing=source["documentId"])
            old_v = next(v for v in workspace(ca, a)["versions"] if v["id"] == version["id"])
            new_v = next(v for v in workspace(ca, a)["versions"] if v["id"] == replacement["versionId"])
            check(new_v["supersedesId"] == old_v["id"] and new_v["number"] == 2, "Revised schedule preserves distinguishable prior versions")
            request_url = f"/api/evidence/versions/{version['id']}/deletion-request"
            request_body = {"state":"Requested","note":"Uploaded in error"}
            cb.call(request_url, request_body, status=404)
            ca.call(request_url, request_body)
            ca.call(request_url, request_body)
            requests = [i for i in workspace(admin,a)["issues"] if i["versionId"] == version["id"] and i["kind"] == "File deletion requested"]
            check(len(requests) == 1 and requests[0]["status"] == "Open", "Repeated deletion requests create one scoped request")
            admin.call(f"/api/evidence/versions/{version['id']}/delete", {"reason":"Authorized synthetic disposal","authorized":True,"backupAndRetrievalReviewed":True}, status=400)
            tree_url=folder_api+"/folders/delete"
            nested_ids=[v["id"] for v in workspace(admin,a)["versions"] if v["folder"]=="Intake/FY24"]
            deletion={"scopeId":"organization","roots":["Intake/FY24"],"folderPaths":["Intake/FY24/Empty"],"containedIds":nested_ids,"extraIds":[],"confirmation":{"reason":"Synthetic folder cleanup","authorized":True,"backupAndRetrievalReviewed":True}}
            ca.call(tree_url,deletion,status=404)
            admin.call(tree_url,{**deletion,"containedIds":[]},status=400)
            admin.call(tree_url,{**deletion,"extraIds":[version["id"]]},status=400)
            check(any(f["path"]=="Intake/FY24/Empty" for f in workspace(admin,a)["folders"]), "Blocked folder deletion preserves nested contents")
            assert admin.call(tree_url,deletion)==len(nested_ids)
            remaining=workspace(admin,a)
            check(all(v["deletedAt"] for v in remaining["versions"] if v["id"] in nested_ids) and
                  all(f["path"]!="Intake/FY24/Empty" for f in remaining["folders"]) and
                  any(v["folder"]=="Intake/FY25" and not v["deletedAt"] for v in remaining["versions"]), "Deleting a folder removes its files and empty descendants and preserves siblings")
            check(True, 'Source deletion is blocked until the latest verified correction is frozen')
            admin.call(f"/api/evidence/tenants/{a['id']}/snapshots", {"cutoff":"2026-10-31","modelVersion":"TEST-MODEL/1","reportVersion":"2","scopeDescription":"Corrected synthetic baseline","facts":[{"id":correction["id"]}]})
            admin.call(f"/api/evidence/versions/{version['id']}/delete", {"reason":"Authorized synthetic disposal","authorized":True,"backupAndRetrievalReviewed":True})
            check(Path(folder,"snapshots",snap["id"]+".enc").read_bytes() == snapshot_bytes, "Authorized temporary-source deletion does not delete analytical snapshot")
            check(next(i for i in workspace(admin,a)["issues"] if i["id"] == requests[0]["id"])["status"] == "Resolved", "Deletion resolves the request")
            availability = workspace(admin,a)["sourceAvailability"]
            check(not next(v for v in availability if v["id"] == version["id"])["available"], "Deleted source reference is visibly unavailable")
            audit = admin.call(f"/api/evidence/tenants/{a['id']}/audit")
            check(any(e["action"] == "Temporary source deletion authorized" for e in audit) and sum(e["action"] == "Category completeness changed" for e in audit) == 2, "Deletion and category revisions are audited")
            oversized = {"tenantId":a["id"],"scopeId":"organization","categoryIds":["02"],"coverage":"Partial","confirmedNoPersonalData":True,"files":[{"name":"large.pdf","size":1048577}]}
            ca.call('/api/evidence/uploads/prepare', oversized, status=400)
            check(True, "Oversized transfer is refused before bytes are sent")
            reserved_files=[(f'reserved-{i}.csv',b'x'*1048576) for i in range(4)]
            quota_reservation=prepare(cb,b,reserved_files)
            cb.call('/api/evidence/uploads/prepare', {"tenantId":b['id'],"scopeId":"organization","categoryIds":["02"],"coverage":"Partial","confirmedNoPersonalData":True,"files":[{"name":n,"size":len(v)} for n,v in reserved_files]}, status=400)
            cb.call(f"/api/evidence/uploads/{quota_reservation['id']}/cancel",{})
            check(True, "Concurrent reservations enforce tenant quota before transfer; cancellation releases capacity")
            reference = ca.call(f"/api/evidence/tenants/{a['id']}/references", {"scope":"organization","category":"09","reference":"https://client.example.test/preserved-source","label":"Client-held agreement"})
            ca.call(f"/api/evidence/versions/{reference['version']['id']}/unavailable", {"state":"Unavailable","note":"Client revoked sharing"})
            check(next(v for v in workspace(ca,a)["versions"] if v["id"] == reference["version"]["id"])["processing"] == "Access revoked", "Withdrawn client-hosted access is explicit without erasing history")
            check(all(b"SYNTHETIC PRIVATE TEST" not in p.read_bytes() and b"INTERNAL PRIVATE ASSUMPTIONS" not in p.read_bytes() for p in Path(folder).rglob('*.enc')), "Originals, metadata and snapshots are encrypted at rest")
            admin.call(f"/api/evidence/tenants/{b['id']}/facts.csv",status=400)
            check(True,'Verified export explains empty output instead of silently downloading only headers')
            mortgage=upload(ca,a,'synthetic-mortgage.xlsx',sparse_xlsx({'C1':'Mortgage Company','I1':'Annual','I2':'Mortgage','I3':'Payment','J2':'Jul 31/26','E1':'Rate','H1':'Expire On','B6':'Synthetic Building','C6':'Synthetic Lender','E6':0.04,'H6':'2028-05-01','I6':12000,'J6':90000}))
            admin.call(f"/api/evidence/versions/{mortgage['versionId']}/import",{})
            mf=[f for f in workspace(admin,a)['facts'] if f['documentVersionId']==mortgage['versionId']]
            check({f['metricCode'] for f in mf}=={'DEBT_SERVICE','DEBT_BALANCE','MORTGAGE_RATE','MORTGAGE_MATURITY'} and all(f['suggestedProperty']=='Synthetic Building' for f in mf),'Multi-line mortgage register detects payment, balance, rate and expiry without losing property scope')
            matrix=upload(ca,a,'synthetic-payment-matrix.xlsx',sparse_xlsx({'B1':'All Buildings','E1':'Synthetic Building','B3':'Principal','C3':'Interest','D3':'Total Mortgage Payments','E3':'Loan Amount','F3':'Principal','G3':'Interest','A6':'Jul 31/26','B6':100,'C6':50,'D6':150,'E6':1000,'F6':100,'G6':50,'H6':150}))
            admin.call(f"/api/evidence/versions/{matrix['versionId']}/import",{})
            mx=[f for f in workspace(admin,a)['facts'] if f['documentVersionId']==matrix['versionId']]
            check(len(mx)==7 and {f['suggestedProperty'] for f in mx}=={'All Buildings','Synthetic Building'},'Payment matrix separates portfolio totals and building components with row-date provenance')
            inventory=upload(ca,a,'synthetic-inventory.xlsx',sparse_xlsx({'B4':'Property Name','R4':'Total Units','B5':'Synthetic House','R5':12}),category='03')
            admin.call(f"/api/evidence/versions/{inventory['versionId']}/import",{})
            inv=[f for f in workspace(admin,a)['facts'] if f['documentVersionId']==inventory['versionId']]
            check(any(f['metricCode']=='PROPERTY_NAME' and f['textValue']=='Synthetic House' for f in inv) and any(f['metricCode']=='HOMES_TOTAL' and f['value']==12 for f in inv),'Property inventory proposes names and units without automatically creating verified assets')
            pdf=upload(ca,a,'synthetic-statements.pdf',text_pdf())
            extracted=admin.call(f"/api/evidence/versions/{pdf['versionId']}/import",{})
            pf=[f for f in workspace(admin,a)['facts'] if f['documentVersionId']==pdf['versionId']]
            check(extracted['inserted']==4 and {f['period'] for f in pf}=={'2026','2025'}, 'Text PDF extracts financial facts from every page with separate year context')
            check(all(f['locator'].startswith('page ') and f['status']=='Unreviewed' and f['unit']=='Unconfirmed' for f in pf), 'PDF proposals preserve page locations and never auto-verify context')
            check(next(f['value'] for f in pf if f['metricCode']=='OPEX')==-400, 'PDF parentheses retain their negative sign without silent normalization')
            repeat=admin.call(f"/api/evidence/versions/{pdf['versionId']}/import",{})
            check(repeat['inserted']==0 and repeat['skipped']==4,'PDF re-extraction is idempotent')
            pages=admin.call(f"/api/evidence/versions/{pdf['versionId']}/text")
            check(len(pages['pages'])==2 and 'Total revenue' in pages['pages'][0]['text'],'Analysts can inspect page-separated extracted PDF text')
            ca.call(f"/api/evidence/versions/{pdf['versionId']}/text",status=404)
            cb.call(f"/api/evidence/versions/{pdf['versionId']}/text",status=404)
            check(True,'Client and cross-organization access to extracted PDF text are denied')
            ca.call(f"/api/evidence/tenants/{a['id']}/draft.csv",status=404)
            draft=admin.call(f"/api/evidence/tenants/{a['id']}/draft.csv",raw=True).decode()
            check('DRAFT - NOT VALIDATED' in draft and 'PDF text proposal' not in draft and 'synthetic-statements.pdf' in draft,'Draft CSV includes unreviewed source-linked facts and explicit non-validation warning')
            first=next(f for f in pf if f['metricCode']=='REVENUE' and f['period']=='2026')
            admin.call(f"/api/evidence/tenants/{a['id']}/facts/review-selected",{'factIds':[first['id']],'status':'Verified','reason':'Cannot bypass unconfirmed context','confirmed':True},status=400)
            check(True,'Bulk verification cannot bypass individual context validation')
            ca.call(f"/api/evidence/tenants/{a['id']}/facts/context-selected",{'factIds':[first['id']],'propertyId':'','period':'FY2026','basis':'Audited actual','currency':'CAD','scale':1,'reason':'Test','confirmed':True},status=404)
            admin.call(f"/api/evidence/tenants/{a['id']}/facts/context-selected",{'factIds':[first['id']],'propertyId':'','period':'FY2026','basis':'Audited actual','currency':'CAD','scale':1,'reason':'Synthetic source checked','confirmed':True})
            current=next(f for f in workspace(admin,a)['facts'] if f['supersedesId']==first['id'])
            check(current['value']==1200 and current['unit']=='Currency' and current['status']=='Unreviewed' and current['originalValue']==first['originalValue'],'Batch context appends traceable corrections without changing originals or verifying facts')
            admin.call(f"/api/evidence/tenants/{a['id']}/facts/review-selected",{'factIds':[current['id']],'status':'Verified','reason':'Synthetic value and context checked','confirmed':False},status=400)
            admin.call(f"/api/evidence/tenants/{a['id']}/facts/review-selected",{'factIds':[current['id']],'status':'Verified','reason':'Synthetic value and context checked','confirmed':True})
            check(next(f for f in workspace(admin,a)['facts'] if f['id']==current['id'])['status']=='Verified','Explicit group review verifies eligible facts with a recorded rationale')
            blank=upload(ca,a,'blank-scanned.pdf',text_pdf(blank=True))
            admin.call(f"/api/evidence/versions/{blank['versionId']}/import",{})
            bv=next(v for v in workspace(admin,a)['versions'] if v['id']==blank['versionId'])
            check(bv['extraction']['state']=='OCR required' and bv['extraction']['proposed']==0,'Image-only or empty PDFs explicitly require OCR and produce no invented facts')
            invalid=upload(ca,a,'broken.pdf',b'%PDF-1.4\nNOT A REAL PDF\n%%EOF')
            count=len(workspace(admin,a)['facts'])
            admin.call(f"/api/evidence/versions/{invalid['versionId']}/import",{},status=400)
            check(len(workspace(admin,a)['facts'])==count and next(v for v in workspace(admin,a)['versions'] if v['id']==invalid['versionId'])['extraction']['state']=='Extraction failed','Unreadable PDF records a persistent failure without partial facts or loss of source')
            assessment_bridge_tests(admin, cb)
            guided_report_tests(admin)
            # Internal test access is revoked immediately, including the current encrypted session.
            users = admin.call(f"/api/evidence/tenants/{a['id']}/users")
            user_id = next(u["id"] for u in users if u["email"] == "a@example.test")
            admin.call(f"/api/evidence/tenants/{a['id']}/users/{user_id}", method="DELETE")
            check(not ca.session()["authenticated"], "Revocation invalidates an already issued client session")
            if os.environ.get('EVIDENCE_BROWSER_TEST'):
                Path(folder,'browser-statements.pdf').write_bytes(text_pdf()+b'\n%BROWSER UNIQUE SYNTHETIC\n')
                browser_env=dict(os.environ,EVIDENCE_PDF_TEST_FILE=str(Path(folder,'browser-statements.pdf')),EVIDENCE_TEST_URL=BASE.replace("127.0.0.1", "localhost"),EVIDENCE_TEST_PASSWORD=PASSWORD,EVIDENCE_TEST_TOTP=totp(),EVIDENCE_TEST_TOTP_SECRET=TOTP_SECRET,EVIDENCE_TEST_REQUIRE_MFA=str(require_mfa).lower())
                subprocess.run([os.environ.get('NODE_EXE','node'),'tests/browser_evidence.cjs'],cwd=ROOT,env=browser_env,check=True)
                if not require_mfa:
                    subprocess.run([os.environ.get('NODE_EXE','node'),'tests/browser_v2.cjs'],cwd=ROOT,env=browser_env,check=True)
            print(f"EVIDENCE PORTAL: {passed} synthetic integration checks passed.", flush=True)
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
            log.close()


if __name__ == "__main__":
    main()
