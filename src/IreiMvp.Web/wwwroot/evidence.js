(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const split = value => String(value || '').split(',').map(v => v.trim()).filter(Boolean);
  const size = bytes => bytes<1024?`${bytes} B`:bytes<1048576?`${(bytes/1024).toFixed(1)} KB`:`${(bytes/1048576).toFixed(2)} MB`;
  let session, workspace, metrics = [], selectedTenant = '', editingDocument = '', transfer, activeXhr, cancelled = false;
  let currentFolder = '', picked = [];
  const isStaff = () => ['IreiAnalyst','IreiAdmin'].includes(session?.profile?.role);
  const isAdmin = () => session?.profile?.role === 'IreiAdmin';
  const scope = () => $('scope').value;
  const endpoint = path => '/api/evidence' + path;
  async function api(path, method = 'GET', body) {
    const response = await fetch(endpoint(path), {method, credentials:'same-origin', headers: {'Content-Type':'application/json','X-CSRF-Token':session?.csrf || ''}, body:body === undefined ? undefined : JSON.stringify(body)});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(data.error || (response.status === 401 ? 'Please sign in again.' : response.status === 429 ? 'Too many sign-in attempts. Wait a minute before retrying.' : 'This operation is unavailable in your authorized scope.'));
    return data;
  }
  async function run(work) { $('message').textContent=''; try { await work(); } catch(e) { $('message').textContent=e.message; $('message').scrollIntoView({block:'nearest'}); } }
  const formData = form => Object.fromEntries(new FormData(form));
  function options(select, values, empty) {
    const previous=select.value; select.innerHTML=(empty === undefined ? '' : `<option value="">${esc(empty)}</option>`)+values.map(v=>`<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('');
    if([...select.options].some(o=>o.value===previous))select.value=previous;
  }
  async function refreshSession() {
    session=await api('/session');document.querySelectorAll('[data-admin-mfa]').forEach(e=>e.hidden=!session.requireAdminMfa);$('prototype').hidden=!session.prototype;$('access').hidden=session.authenticated;$('workspace').hidden=!session.authenticated;$('logout').hidden=!session.authenticated;
    if(!session.authenticated){$('identity').textContent='Secure evidence submission';return;}
    $('identity').textContent=`${session.profile.email} · ${session.profile.role}`;
    options($('organization'),session.profile.tenants.map(t=>({id:t.id,name:t.name})));
    document.querySelectorAll('[data-staff]').forEach(e=>e.hidden=!isStaff());document.querySelectorAll('[data-admin]').forEach(e=>e.hidden=!isAdmin());
    if(session.profile.tenants.length){if(!session.profile.tenants.some(t=>t.id===selectedTenant))selectedTenant=$('organization').value;metrics=await api('/metrics');await loadWorkspace();}
    else {$('org-title').textContent='Create the first pilot organization';showTab('administration');}
  }
  async function loadWorkspace() { const tenant=selectedTenant;const result=await api(`/tenants/${tenant}`);if(tenant!==selectedTenant)return;workspace=result;render(); }
  function render() {
    const org=workspace.organization;$('org-title').textContent=org.name;$('scope-description').textContent=`${org.pilotScope} · Reporting cut-off ${org.reportingCutoff}${org.representativeSample ? ' · Representative sample: detailed evidence does not imply full-portfolio coverage.' : ''}`;
    options($('scope'),org.scopes.map(id=>({id,name:id})));$('disclosure').textContent=workspace.disclosure;
    $('policy-summary').innerHTML=`<p>Support: ${esc(org.contact || 'Contact your IREI pilot coordinator.')}</p><p>Agreement: ${esc(org.policy.agreementReference || 'To be confirmed before live confidential intake.')}</p><p>Hosting: ${esc(org.policy.hostingLocation || 'Not yet approved')} · Temporary source schedule: ${esc(org.policy.sourceRetentionDays)} days · Derived-record schedule: ${esc(org.policy.derivedRetentionDays)} days</p><p>${esc(org.policy.processorsAndBackups)}</p><p>Client source preservation: ${esc(org.policy.clientSourceLocation || 'Protocol pending')} · Secondary uses: ${esc(org.policy.secondaryUses)}</p>`;
    const categories=workspace.categories.map(c=>({id:c.id,name:`${c.id} · ${c.title}`}));
    document.querySelectorAll('.category-options').forEach(s=>options(s,categories,s.form?.id==='upload-form'?'File now, categorize later':undefined));options($('filter-category'),categories,'All categories');
    const properties=workspace.properties.map(p=>({id:p.id,name:`${p.clientPropertyId} · ${p.name}`}));options($('filter-property'),properties,'All properties');document.querySelectorAll('.property-options').forEach(s=>options(s,properties,'Organization-wide'));
    document.querySelectorAll('.version-options').forEach(s=>options(s,workspace.versions.filter(v=>v.processing==='Accepted'&&!v.deletedAt).map(v=>({id:v.id,name:`${v.name} · v${v.number}`})),''));
    options($('replace-document'),workspace.documents.filter(d=>d.scopeId===scope()).map(d=>({id:d.id,name:d.label})),'New evidence');
    options($('metric-options'),metrics.map(m=>({id:m.code,name:m.label})));
    $('categories').innerHTML=workspace.categories.map(c=>{const st=c.states.find(s=>s.scopeId===scope());return `<details><summary><span class="priority">${esc(c.priority)}</span><strong>${esc(c.id)} · ${esc(c.title)}</strong><small>${esc(c.description)}</small><span class="category-stats">${c.fileCount} files · ${size(c.bytes)} · ${c.outstanding} outstanding · ${esc(st?.state || (c.fileCount?'In progress':'Not started'))}</span></summary><div class="category-body"><p>${esc(c.examples)}</p><p><small>Last upload: ${esc(c.lastUpload || 'None')}<br>${esc(st?.note || '')}</small></p><button data-upload="${c.id}" class="primary">Upload files</button><label>Availability or completeness<select data-category-state="${c.id}">${['Not started','In progress','Submitted','Not available','Not applicable','Will provide later','Clarification required',...(isStaff()?['Review complete']:[])].map(v=>`<option ${v===st?.state?'selected':''}>${esc(v)}</option>`).join('')}</select></label><button data-save-category="${c.id}">Save status</button></div></details>`;}).join('');
    renderDocuments();renderFacts();renderSnapshots();renderIssues();
    $('assessment-list').innerHTML=(workspace.assessments||[]).map(a=>`<p><a href="${esc(a.url)}">Open working assessment · ${esc(a.currentYear)}</a> · <a href="/api/evidence/assessments/${esc(a.id)}/report" target="_blank" rel="noopener">Open draft report / save PDF</a> · ${esc(a.createdUtc.slice(0,16))} · version ${a.version}</p>`).join('');
    $('receipts').innerHTML=workspace.receipts.filter(r=>r.scopeId===scope()).reverse().map(r=>`<details><summary>Batch ${esc(r.id.slice(0,8))} · ${r.files.length} files · ${esc(r.reportingPeriod || 'Period not stated')}</summary>${r.files.map(f=>`<p>${esc([f.folder,f.name].filter(Boolean).join('/'))} · ${esc(f.state)} · ${esc(f.message)}</p>`).join('')}</details>`).join('')||'<p>No upload batches yet.</p>';
    $('snapshot-facts').innerHTML=workspace.facts.filter(f=>f.status==='Verified').map(f=>`<label class="check"><input type="checkbox" name="factIds" value="${esc(f.id)}">${esc(f.metricCode)} · ${esc(f.value ?? (f.textValue||"No data available"))} ${esc(f.currency)} · ${esc(f.period)} · ${esc(f.locator)}</label>`).join('')||'<p>No verified facts available.</p>';
    const policy=$('policy-form');for(const [name,value] of Object.entries(org.policy)){const element=policy.elements[name];if(element){if(element.type==='checkbox')element.checked=!!value;else element.value=value??'';}}
    $('snapshot-form').elements.cutoff.value=org.reportingCutoff;
  }
  function showTab(id){document.querySelectorAll('.tab').forEach(e=>e.hidden=e.id!==id);document.querySelectorAll('#tabs button').forEach(b=>b.classList.toggle('selected',b.dataset.tab===id));}
  function deletionAction(version) {
    const pending = workspace.issues.some(i=>i.versionId===version.id && i.kind==='File deletion requested' && i.status==='Open');
    if (pending && !isAdmin()) return '<span>Deletion requested</span> ';
    return `<button data-delete="${esc(version.id)}">${isAdmin()?'Delete file':'Request deletion'}</button>`;
  }
  function canSelectForDeletion(version,doc){
    return doc.sourceMode!=='ClientHosted' && (isAdmin() || !workspace.issues.some(i=>i.versionId===version.id && i.kind==='File deletion requested' && i.status==='Open'));
  }
  function visibleChoices(){return [...document.querySelectorAll('#document-table [data-deletable], #subfolders [data-folder-check]')];}
  function updateFileSelection(){
    const choices=visibleChoices(), count=choices.filter(box=>box.checked).length;
    const all=$('select-visible-files');
    all.disabled=!choices.length;all.checked=count>0 && count===choices.length;
    all.indeterminate=count>0 && count<choices.length;
    $('archive').disabled=!document.querySelector('#subfolders [data-folder-check]:checked, #document-table .source-check:checked');
    $('delete-selected').disabled=!count;
    $('delete-selected').textContent=isAdmin()?'Delete selected':'Request deletion of selected';
    $('files-selected-count').textContent=count?count+' selected':'';
  }
  $('select-visible-files').onchange=e=>{
    visibleChoices().forEach(box=>box.checked=e.target.checked);updateFileSelection();
  };
  $('document-table').onchange=updateFileSelection;
  $('subfolders').onchange=updateFileSelection;
  $('delete-selected').onclick=()=>{
    const selected=visibleChoices().filter(box=>box.checked);
    openDeletion(selected.filter(box=>!box.hasAttribute('data-folder-check')).map(box=>box.value),
      selected.filter(box=>box.hasAttribute('data-folder-check')).map(box=>box.value));
  };
  let activeFile='';
  function showFileDetails(id){
    activeFile=id;
    const pane=$('file-details');
    const v=workspace.versions.find(item=>item.id===id);
    pane.hidden=!v;
    $('document-table').querySelectorAll('[data-file-row]').forEach(row=>{
      const active=row.dataset.fileRow===id;
      row.classList.toggle('active-file',active);
      row.querySelector('[data-open-file]').setAttribute('aria-expanded',String(active));
    });
    if(!v){pane.replaceChildren();return;}
    const d=workspace.documents.find(item=>item.id===v.documentId);
    const available=workspace.sourceAvailability.find(a=>a.id===v.id)?.available;
    pane.innerHTML=`<button type="button" id="close-file-details" aria-label="Close file details">×</button><h3>${esc(v.name)}</h3>
      <p>${esc(v.folder||'All files')} · Version ${v.number} · ${size(v.size)}</p>
      <div class="file-commands">${d.sourceMode==='ClientHosted'?'':deletionAction(v)}${v.processing==='Accepted'&&!v.deletedAt?`<button data-download="${v.id}">Download source</button>`:''}<button data-metadata="${d.id}">Edit associations</button><button data-unavailable="${v.id}">Report privacy concern / revoke reference</button>${isStaff()&&v.processing==='Accepted'?`<button data-review-version="${v.id}">Review source context</button>`:''}${isStaff()&&['.csv','.xlsx','.pdf'].includes(v.extension)&&v.processing==='Accepted'?`<button data-import="${v.id}">Extract data / refresh preview</button>${v.extension==='.pdf'?`<button data-pdf-text="${v.id}">Read extracted text</button>`:''}`:''}${isStaff()&&v.extraction?`<button data-preview="${v.id}">View data preview</button>`:''}${isAdmin()?`<button data-rescan="${v.id}">Retry screening</button>`:''}</div>
      <h4>File details</h4><dl>
      ${Object.entries({'Uploaded':v.uploadedAt,'File ID':v.id,'Categories':d.categoryIds.join(', ')||'To be categorized','Reporting period':v.reportingPeriod||d.reportingPeriod||'Period not yet supplied','Properties':d.propertyIds.map(id=>workspace.properties.find(p=>p.id===id)?.name||id).join(', ')||'Property mapping pending / organization-wide','Coverage':d.coverage,'Scope':d.scopeId,'Processing':v.processing,'Validation':v.validation,'Extraction':v.extraction?.state||'Not extracted','Source':available?'Source reference available':'Source copy unavailable; see retention/retrieval protocol','Retention':v.retention}).map(([key,value])=>`<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')}</dl><p>${esc(v.message)}</p>`;
    $('close-file-details').onclick=()=>{const trigger=$('document-table').querySelector('tr.active-file [data-open-file]');showFileDetails('');trigger?.focus();};
  }
  $('document-table').onclick=e=>{
    if(e.target.closest('input'))return;
    const row=e.target.closest('[data-file-row]');
    if(row){showFileDetails(row.dataset.fileRow);if(window.matchMedia('(max-width:800px)').matches)$('file-details').scrollIntoView({block:'nearest'});}
  };
  function renderDocuments(){
    const docs=workspace.documents.filter(d=>d.scopeId===scope()&&(!$('filter-category').value||d.categoryIds.includes($('filter-category').value))&&(!$('filter-property').value||d.propertyIds.includes($('filter-property').value)));
    const scoped = workspace.versions.filter(v=>!v.deletedAt && docs.some(d=>d.id===v.documentId));
    $('download-current').hidden=!currentFolder;
    const prefix = currentFolder ? currentFolder+'/' : '';
    const paths=[...workspace.folders.filter(f=>f.scopeId===scope()).map(f=>f.path), ...scoped.map(v=>v.folder||'')];
    const folders = new Set(paths.filter(path=>path.startsWith(prefix)&&path!==currentFolder).map(path=>path.slice(prefix.length).split('/')[0]));
    const parts = currentFolder ? currentFolder.split('/') : [];
    $('folder-nav').innerHTML=['All files',...parts].map((name,i)=>`<button data-folder="${esc(parts.slice(0,i).join('/'))}">${esc(name)}</button>`).join(' / ');
    $('subfolders').innerHTML=[...folders].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).map(name=>`<tr><td>${isAdmin()?`<input type="checkbox" data-folder-check value="${esc(prefix+name)}" aria-label="Select folder ${esc(name)}">`:''}</td><td><button class="entry-name" data-folder="${esc(prefix+name)}"><span class="folder-icon" aria-hidden="true"></span>${esc(name)}</button></td><td></td><td>Folder</td><td></td></tr>`).join('');

    const searching = ['filter-name','filter-period','filter-status','filter-category','filter-property'].some(id=>$(id).value);
    const versions=scoped.filter(v=>(searching ? (v.folder||'').startsWith(prefix) : (v.folder||'')===currentFolder)&&docs.some(d=>d.id===v.documentId)&&(v.reportingPeriod||docs.find(d=>d.id===v.documentId)?.reportingPeriod||'').toLowerCase().includes($('filter-period').value.toLowerCase())&&v.name.toLowerCase().includes($('filter-name').value.toLowerCase())&&(!$('filter-status').value||[v.validation,v.processing].includes($('filter-status').value)||($('filter-status').value==='Needs attention'&&(['Rejected','Quarantined'].includes(v.processing)||!docs.find(d=>d.id===v.documentId)?.categoryIds.length))));
    const sorted=versions.sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})||b.number-a.number);
    $('document-table').innerHTML=sorted.map(v=>{
      const d=docs.find(doc=>doc.id===v.documentId);
      const type=v.extension?.slice(1).toUpperCase()||'File';
      return `<tr data-file-row="${esc(v.id)}"><td><input type="checkbox" class="source-check" value="${esc(v.id)}" aria-label="Select ${esc(v.name)}" ${canSelectForDeletion(v,d)?'data-deletable':(isStaff()?'':'disabled')}></td><td><button type="button" class="entry-name" data-open-file aria-controls="file-details" aria-expanded="false"><span class="file-icon" aria-hidden="true"></span>${esc(v.name)}</button>${v.number>1?` <small>v${v.number}</small>`:''}${searching&&v.folder?`<small class="file-path">${esc(v.folder)}</small>`:''}</td><td>${esc(v.uploadedAt?.slice(0,10))}</td><td>${esc(type)}</td><td>${size(v.size)}</td></tr>`;
    }).join('');
    $('folder-empty').hidden=!!(folders.size||versions.length);
    $('folder-empty').textContent=searching?'No matching items.':'This folder is empty. Drop files or folders here.';
    showFileDetails(versions.some(v=>v.id===activeFile)?activeFile:'');
    updateFileSelection();
  }
  let factPage=0;
  function refreshFactOptions(){
    options($('fact-source'),workspace.versions.filter(v=>v.processing==='Accepted'&&!v.deletedAt).map(v=>({id:v.id,name:v.name})), 'All source files');
    options($('fact-property'),[...new Set(workspace.facts.map(f=>f.propertyId||f.suggestedProperty||'__org'))].sort().map(id=>({id,name:id==='__org'?'Organization-wide / scope unconfirmed':workspace.properties.find(p=>p.id===id)?.name||id})), 'All proposed properties / sheets');
    options($('fact-period'),[...new Set(workspace.facts.map(f=>f.period))].sort().map(id=>({id,name:id||'Period missing'})), 'All periods');
  }
  function filteredFacts(){return workspace.facts.filter(f=>!['Rejected','Superseded'].includes(f.status)&&(!$('fact-source').value||f.documentVersionId===$('fact-source').value)&&(!$('fact-property').value||(f.propertyId||f.suggestedProperty||'__org')===$('fact-property').value)&&(!$('fact-period').value||f.period===$('fact-period').value)&&(!$('fact-status').value||f.status===$('fact-status').value)&&`${f.metricCode} ${f.sourceLabel||''} ${f.locator}`.toLowerCase().includes($('fact-search').value.toLowerCase()));}
  function renderFacts(){
    refreshFactOptions();const facts=filteredFacts();factPage=Math.max(0,Math.min(factPage,Math.ceil(facts.length/200)-1));const visible=facts.slice(factPage*200,(factPage+1)*200);
    $('facts-count').textContent=`${facts.length} matching facts · page ${factPage+1} of ${Math.max(1,Math.ceil(facts.length/200))}`;
    $('facts-prev').disabled=factPage===0;$('facts-next').disabled=(factPage+1)*200>=facts.length;
    const extracted=workspace.versions.filter(v=>v.extraction);$('extraction-summary').innerHTML=extracted.map(v=>`<details><summary>${esc(v.name)} · ${esc(v.extraction.state)} · ${v.extraction.proposed} candidates</summary><p>${esc(v.extraction.sections.join(', '))}</p>${v.extraction.warnings.map(w=>`<p>${esc(w)}</p>`).join('')}</details>`).join('')||'<p>No extraction results yet. Click Extract ready documents to start.</p>';
    const context=f=>f.unit&&f.unit!=='Unconfirmed'&&f.period&&f.period!=='Unconfirmed'&&f.basis&&f.basis!=='Unconfirmed';
    const conflicts=workspace.issues.filter(i=>!i.contextPending&&i.status==='Open'&&i.severity==='Material'&&facts.some(f=>f.id===i.factId||f.documentVersionId===i.versionId)).length;
    let summary=`<div class="preview-stats"><div><b>${facts.length}</b> extracted records</div><div><b>${facts.filter(f=>f.status==='Verified').length}</b> ready after review</div><div><b>${facts.filter(f=>!context(f)).length}</b> need shared details</div><div><b>${conflicts}</b> source questions</div></div>`;
    if(!$('fact-source').value||!$('fact-period').value||!$('fact-property').value)summary+='<p>Choose one source file, period and proposed property/sheet to see metric values without mixing scenarios or counting summaries twice.</p>';
    else {
      const groups=Object.groupBy?Object.groupBy(facts,f=>f.metricCode):facts.reduce((a,f)=>((a[f.metricCode]??=[]).push(f),a),{});
      summary+='<div class="preview-metrics">'+Object.entries(groups).map(([code,rows])=>{const unique=[...new Set(rows.map(f=>`${f.value??f.textValue} ${f.currency} ${f.unit}`))];return `<div class="card"><b>${esc(metrics.find(m=>m.code===code)?.label||code)}</b><p>${unique.length===1?esc(unique[0]):`${unique.length} competing values — review sources`}</p><small>${rows.every(f=>f.status==='Verified')?'Verified source facts':'DRAFT · unreviewed or qualified evidence'} · ${rows.length} source rows</small></div>`;}).join('')+'</div>';
      const numeric=code=>{const rows=(groups[code]||[]).filter(f=>f.value!==null);if(rows.length!==1||!context(rows[0]))return null;return rows[0];};
      const checks=[];const checkSum=(label,total,codes)=>{const target=numeric(total),parts=codes.map(numeric);if(!target||parts.some(f=>!f))return;const rows=[target,...parts];if(new Set(rows.map(f=>`${f.currency}|${f.unit}|${f.basis}`)).size!==1)return;const sum=parts.reduce((a,f)=>a+Number(f.value),0),difference=Number(target.value)-sum;checks.push(`${label}: ${Math.abs(difference)<=0.01?'arithmetic agrees':'difference '+difference.toLocaleString(undefined,{maximumFractionDigits:2})}. This checks arithmetic only, not factual accuracy.`);};
      checkSum('Principal + interest versus debt service','DEBT_SERVICE',['DEBT_PRINCIPAL','DEBT_INTEREST']);checkSum('Organization + building expenses versus operating expenses','OPEX',['OPEX_SOCIETY','OPEX_BUILDINGS']);
      if(checks.length)summary+='<div class="card"><h3>Reconciliation checks</h3>'+checks.map(c=>`<p>${esc(c)}</p>`).join('')+'</div>';else summary+='<p class="muted">Reconciliation not assessed: a single comparable set of confirmed components and totals is required. A clear preview is not proof of accuracy.</p>';
      summary+='<p>Values are source observations, not totals across files. Proposed property matches and formula caches require review. Missing values are not zero.</p>';
    }
    $('data-preview').innerHTML=summary;
    $('fact-table').innerHTML=`<table><thead><tr><th>Select</th><th>Field / proposed scope</th><th>Value and basis</th><th>Source</th><th>Validation</th><th>Actions</th></tr></thead><tbody>${visible.map(f=>`<tr><td>${!['Verified'].includes(f.status)?`<input type="checkbox" class="fact-check" value="${esc(f.id)}" aria-label="Select ${esc(f.metricCode)}">`:''}</td><td>${esc(f.metricCode)}<br>${esc(workspace.properties.find(p=>p.id===f.propertyId)?.name||f.suggestedProperty||'Organization-wide / scope unconfirmed')}<br><small>${esc(f.sourceLabel)}</small></td><td>${esc(f.value??(f.textValue||'No data available'))} ${esc(f.currency)}<br>${esc(f.unit)} · ${esc(f.period)}<br>${esc(f.basis)}</td><td>${esc(workspace.versions.find(v=>v.id===f.documentVersionId)?.name)}<br>${esc(f.locator)}<br><small>Original: ${esc(f.originalValue)}</small>${workspace.sourceAvailability.find(v=>v.id===f.documentVersionId)?.available?`<br><button data-download="${f.documentVersionId}">Download source</button>`:''}</td><td>${esc(f.status)}<br>${context(f)?'Context recorded':'Context needs confirmation'}</td><td>${!['Verified'].includes(f.status)?`<button data-review-fact="${f.id}">Review</button>`:''}<button data-correct="${f.id}">Propose correction</button></td></tr>`).join('')}</tbody></table>`;
  }
  function renderSnapshots(){ $('snapshots').innerHTML=workspace.snapshots.map(s=>`<article class="card"><span class="badge">${s.published?'Published report':'Factual baseline for validation'}</span><h3>${esc(s.cutoff)} · ${esc(s.scopeDescription)}</h3><p>${s.representativeSample?'Representative sample: do not infer full-portfolio detailed coverage.':''}</p><details><summary>Review factual inputs</summary><div class="table-scroll"><table><tr><th>Metric</th><th>Value</th><th>Period / basis</th><th>Source</th></tr>${s.factualSummary.map(f=>`<tr><td>${esc(f.metricCode)}</td><td>${esc(f.value??f.textValue)} ${esc(f.currency)} ${esc(f.unit)}</td><td>${esc(f.period)}<br>${esc(f.basis)}</td><td>${esc(f.locator)}</td></tr>`).join('')}</table></div></details>${s.signoffs.map(v=>`<p>${esc(v.decision)} · ${esc(v.date)} · ${esc(v.note)}</p>`).join('')}${session.profile.role==='ClientApprover'?`<button data-validate="${s.id}">Confirm facts / request corrections</button>`:''}${isStaff()?`<button data-snapshot="${s.id}">Download internal snapshot</button>`:''}${isAdmin()?`<button data-publish="${s.id}">Publish authorized report</button>`:''}${s.report?`<h3>Approved client report</h3><p>${esc(s.report).replace(/\n/g,'<br>')}</p>`:''}</article>`).join('')||'<p>No frozen baseline yet. Uploaded files are not an approved assessment.</p>'; }
  let issuePage=0;
  function renderIssues(){
    options($('issue-source'),workspace.versions.map(v=>({id:v.id,name:v.name})),'All source files');
    const rows=workspace.issues.filter(i=>(!$('issue-source').value||i.versionId===$('issue-source').value)&&($('issue-history').checked||!i.contextPending));
    issuePage=Math.max(0,Math.min(issuePage,Math.ceil(rows.length/50)-1));$('issues-count').textContent=`${rows.length} questions · ${workspace.issues.filter(i=>i.contextPending).length} original extraction flags retained · page ${issuePage+1} of ${Math.max(1,Math.ceil(rows.length/50))}`;
    $('issues-prev').disabled=issuePage===0;$('issues-next').disabled=(issuePage+1)*50>=rows.length;
    $('issues').innerHTML=rows.slice(issuePage*50,(issuePage+1)*50).map(i=>`<article class="card"><span class="badge">${i.contextPending?'Original extraction flag':esc(i.status)+' · '+esc(i.severity)} · ${esc(i.availability)}</span><h3>${esc(i.kind)}</h3><p>${esc(i.question)}</p><p><small>Owner ${esc(i.owner||'To assign')} · Due ${esc(i.dueDate||'To confirm')}</small></p><p>${esc(i.response)}</p>${i.resolution?`<p>Resolution: ${esc(i.resolution)}</p>`:''}<label>Availability<select data-availability="${i.id}">${["Not stated","Not available","Not applicable","Will provide later","Provided","Clarification required"].map(v=>`<option ${i.availability===v?"selected":""}>${esc(v)}</option>`).join("")}</select></label><button data-respond="${i.id}">Respond</button>${isStaff()?`<button data-resolve="${i.id}">Resolve with rationale</button>`:''}</article>`).join('')||'<p>No clarification requests recorded.</p>'; }
  async function download(path,name){const response=await fetch(endpoint(path),{credentials:'same-origin'});if(!response.ok){const data=await response.json();throw Error(data.error||'Download unavailable');}const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  async function prepareDownload(versionIds,archive){const selection=await api('/downloads','POST',{tenantId:selectedTenant,versionIds,categoryId:archive?$('filter-category').value:'',propertyId:archive?$('filter-property').value:'',reportingPeriod:archive?$('filter-period').value:'',archive});for(const part of selection.parts)await download(`/downloads/${encodeURIComponent(part.token)}`,archive?`evidence-part-${part.part}.zip`:(workspace.versions.find(v=>v.id===versionIds[0])?.name||'source'));}
  let pickedDirectories=[], uploadBatches=[];
  function openUpload(category){uploadBatches=[];pickedDirectories=[];$('upload-destination').textContent='Destination: All files'+(currentFolder?' / '+currentFolder:'');picked=[];$('selection-count').textContent='';$('start-upload').textContent='Upload files';$('upload-form').reset();$('upload-form').elements.category.value=category;$('upload-error').textContent='';$('transfer-progress').innerHTML='';$('start-upload').disabled=false;$('upload-limits').textContent=`Per file ${size(session.limits.fileLimitBytes)} · per batch ${size(session.limits.batchLimitBytes)} · up to ${session.limits.batchFileLimit} files.`;transfer=null;cancelled=false;$('upload-dialog').showModal();}
  function uploadOne(file,id,index,row){return new Promise((resolve,reject)=>{const xhr=new XMLHttpRequest();activeXhr=xhr;xhr.open('POST',endpoint(`/uploads/${id}/${index}`));xhr.setRequestHeader('X-CSRF-Token',session.csrf);xhr.setRequestHeader('Content-Type','application/octet-stream');xhr.upload.onprogress=e=>{const line=$(`progress-${row}`);if(line&&e.lengthComputable)line.querySelector('progress').value=e.loaded/e.total;};xhr.onload=()=>{let data;try{data=JSON.parse(xhr.responseText);}catch{reject(Error('Transfer response unavailable; refresh receipts before retrying.'));return;}if(xhr.status>=200&&xhr.status<300)resolve(data);else reject(Error(data.error||'Transfer failed; retry this file.'));};xhr.onerror=()=>reject(Error('Connection lost. Successful files remain saved; retry failed transfers.'));xhr.onabort=()=>reject(Error('Transfer cancelled.'));xhr.send(file);});}
  $('upload-form').onsubmit=async e=>{e.preventDefault();$('upload-error').textContent='';const form=e.target,tenantId=selectedTenant,scopeId=scope(),dialog=$('upload-dialog'),close=form.querySelector('[data-close]');const files=picked.map(item=>item.file);if(!files.length&&!pickedDirectories.length){$('upload-error').textContent='Choose files to upload.';return;}$('start-upload').disabled=true;cancelled=false;close.disabled=true;dialog.oncancel=event=>event.preventDefault();try{
    for(const path of pickedDirectories){
      const split=path.lastIndexOf('/');
      await api(`/tenants/${tenantId}/folders`,'POST',{scopeId,parent:split<0?'':path.slice(0,split),name:path.slice(split+1)});
    }
    if(!files.length){await loadWorkspace();$('upload-error').textContent='Folders saved.';return;}
    const data=formData(form);
    if(data.existingDocumentId && picked.length!==1)throw Error('Select one file when replacing a document.');
    if(!uploadBatches.length){
      let batch,bytes=0;
      for(const [row,item] of picked.entries()){
        if(!batch || batch.items.length>=session.limits.batchFileLimit || bytes+item.file.size>session.limits.batchLimitBytes){
          batch={start:row,items:[],receipt:null};uploadBatches.push(batch);bytes=0;
        }
        batch.items.push(item);bytes+=item.file.size;
      }
      $('transfer-progress').innerHTML=picked.map(({file,folder},i)=>`<div class="progress-line" id="progress-${i}"><b>${esc([folder,file.name].filter(Boolean).join('/'))}</b><progress max="1" value="0"></progress><span>Queued</span></div>`).join('');
    }
    for(const batch of uploadBatches){
      if(cancelled)break;
      batch.receipt??=await api('/uploads/prepare','POST',{tenantId,scopeId,categoryIds:data.category?[data.category]:[],propertyIds:[],reportingPeriod:data.reportingPeriod,documentDate:data.documentDate,coverage:data.coverage,notes:data.notes,existingDocumentId:data.existingDocumentId||null,deliberateNewVersion:form.elements.deliberateNewVersion.checked,confirmedNoPersonalData:form.elements.confirmedNoPersonalData.checked,files:batch.items.map(({file,folder})=>({name:file.name,size:file.size,folder}))});
      transfer=batch.receipt;
      for(const [i,{file}] of batch.items.entries()){
        if(cancelled)break;
        if(['Uploaded','Duplicate','Quarantined','Rejected'].includes(batch.receipt.files[i].state))continue;
        const row=batch.start+i,line=$(`progress-${row}`).querySelector('span');
        try{
          const result=await uploadOne(file,batch.receipt.id,i,row);
          batch.receipt.files[i]=result;line.textContent=result.state+' · '+result.message;
          if(isStaff()&&$('extract-upload').checked&&result.state==='Uploaded'&&result.versionId&&file.size>0&&/\.(csv|xlsx|pdf)$/i.test(file.name)){
            try{await api(`/versions/${result.versionId}/import`,'POST',{});}catch(err){line.textContent+=' · Extraction needs attention: '+err.message;}
          }
        }catch(err){batch.receipt.files[i].state='Failed';line.textContent=err.message;}
      }
    }
    await loadWorkspace();
    const failed=uploadBatches.some(b=>b.receipt?.files.some(f=>f.state==='Failed'));
    $('upload-error').textContent=cancelled?'Upload cancelled.':failed?'Some transfers failed. Retry with this selection.':'Receipts saved. Uploaded evidence remains unverified.';
    $('start-upload').textContent='Retry failed transfers';
  }catch(err){$('upload-error').textContent=err.message;}finally{$('start-upload').disabled=false;activeXhr=null;close.disabled=false;dialog.oncancel=null;}};
  function selectFiles(items, directories=[]) {
    if($('start-upload').disabled)return;
    uploadBatches=[];
    pickedDirectories=directories.map(path=>[currentFolder,path].filter(Boolean).join('/'));
    picked = items.map(({file,folder})=>({file,folder:[currentFolder,folder].filter(Boolean).join('/')}));
    transfer = null;
    $('start-upload').textContent='Upload files';
    $('selection-count').textContent=`${picked.length} files selected`+(directories.length?` · ${directories.length} empty folders`:'');

  }
  $('choose-upload-files').onclick=()=>$('upload-files').click();
  $('upload-files').onchange=e=>selectFiles(Array.from(e.target.files,file=>({file,folder:''})));
  $('directory-input').onchange=e=>selectFiles(Array.from(e.target.files,file=>({file,folder:file.webkitRelativePath.split('/').slice(0,-1).join('/')})));
  async function collectEntry(entry,folder,items,empty) {
    if(entry.isFile){const file=await new Promise((ok,fail)=>entry.file(ok,fail));items.push({file,folder});return;}
    const reader=entry.createReader(), path=[folder,entry.name].filter(Boolean).join('/');
    let hasChildren=false;
    for(;;){const children=await new Promise((ok,fail)=>reader.readEntries(ok,fail));if(!children.length)break;
      hasChildren=true;for(const child of children)await collectEntry(child,path,items,empty);
    }
    if(!hasChildren)empty.push(path);
  }
  $('cancel-upload').onclick=()=>run(async()=>{cancelled=true;activeXhr?.abort();if(transfer)await api(`/uploads/${transfer.id}/cancel`,'POST',{});transfer=null;await loadWorkspace();});
  for(const drop of [$('dropzone'),$('file-drop')]){
    drop.ondragover=e=>{e.preventDefault();drop.classList.add('drag');};
    drop.ondragleave=()=>drop.classList.remove('drag');
    drop.ondrop=async e=>{
      e.preventDefault();drop.classList.remove('drag');
      const entries=Array.from(e.dataTransfer.items||[],i=>i.webkitGetAsEntry?.()).filter(Boolean);
      const files=Array.from(e.dataTransfer.files);
      if(drop.id==='file-drop')openUpload('');
      if($('start-upload').disabled)return;
      try {const items=[],empty=[];for(const entry of entries)await collectEntry(entry,'',items,empty);
        selectFiles(entries.length?items:files.map(file=>({file,folder:''})),empty);
      }catch{selectFiles([]);$('upload-error').textContent='Folder could not be read. Use the folder picker in the upload dialog.';}
    };
  }
  for(const id of ['folder-nav','subfolders'])$(id).onclick=e=>{
    const button=e.target.closest('[data-folder]');if(button){currentFolder=button.dataset.folder;renderDocuments();}
  };
  $('download-current').onclick=()=>run(()=>downloadFolder(currentFolder));
  $('download-all').onclick=()=>run(()=>downloadFolder(''));
  function downloadFolder(folder){
    const query=new URLSearchParams({scope:scope(),folder});
    return download(`/tenants/${selectedTenant}/folder-download?${query}`,(folder.split('/').pop()||'All files')+'.zip');
  }
  $('upload-directory').onclick=async()=>{
    openUpload('');
    if(!window.showDirectoryPicker){$('directory-input').click();return;}
    try{
      const root=await window.showDirectoryPicker({mode:'read'}), items=[], empty=[];
      async function visit(directory,path){
        let children=0;
        for await(const item of directory.values()){
          children++;
          if(item.kind==='directory')await visit(item,path+'/'+item.name);
          else items.push({file:await item.getFile(),folder:path});
        }
        if(!children)empty.push(path);
      }
      await visit(root,root.name);selectFiles(items,empty);
    }catch(err){if(err.name!=='AbortError')$('upload-error').textContent='Use the folder picker below or drop the folder here.';}
  };
  $('import-directory').onclick=()=>$('directory-input').click();
  $('add-directory').onclick=()=>{
    $('create-folder-form').reset();$('folder-error').textContent='';
    $('folder-parent').textContent='Location: All files'+(currentFolder?' / '+currentFolder:'');
    $('create-folder-dialog').showModal();
  };
  $('create-folder-form').onsubmit=async e=>{
    e.preventDefault();const form=e.target, submit=form.querySelector('.primary');
    submit.disabled=true;
    try{
      const folder=await api(`/tenants/${selectedTenant}/folders`,'POST',{scopeId:scope(),parent:currentFolder,name:form.elements.folderName.value});
      await loadWorkspace();
      currentFolder=folder.path;renderDocuments();$('create-folder-dialog').close();
    }catch(err){$('folder-error').textContent=err.message;}
    finally{submit.disabled=false;}
  };

  $('login').onsubmit=e=>{e.preventDefault();run(async()=>{await api('/login','POST',formData(e.target));e.target.reset();await refreshSession();});};
  $('accept').onsubmit=e=>{e.preventDefault();run(async()=>{await api('/accept-invitation','POST',formData(e.target));e.target.reset();await refreshSession();});};
  $('logout').onclick=()=>run(async()=>{cancelled=true;activeXhr?.abort();await api('/logout','POST',{});workspace=null;currentFolder='';picked=[];await refreshSession();});
  $('organization').onchange=()=>run(async()=>{currentFolder='';selectedTenant=$('organization').value;await loadWorkspace();});$('scope').onchange=()=>{currentFolder='';render();};
  $('tabs').onclick=e=>{const b=e.target.closest('[data-tab]');if(b)showTab(b.dataset.tab);};
  ['filter-category','filter-property','filter-period','filter-status','filter-name'].forEach(id=>$(id).oninput=renderDocuments);
  document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
  $('categories').onclick=e=>{const upload=e.target.closest('[data-upload]');if(upload)openUpload(upload.dataset.upload);const save=e.target.closest('[data-save-category]');if(save)run(async()=>{const id=save.dataset.saveCategory;const note=prompt('Explanation or next step (optional):','');if(note===null)return;const state=document.querySelector(`[data-category-state="${id}"]`).value;await api(`/tenants/${selectedTenant}/categories/${id}/${encodeURIComponent(scope())}`,'POST',{state,note});await loadWorkspace();});};
  $('ready').onclick=()=>run(async()=>{const note=prompt('Intake completeness note. This does not approve factual inputs or analysis.','');if(note===null)return;await api(`/tenants/${selectedTenant}/ready/${encodeURIComponent(scope())}`,'POST',{state:'Submitted',note});await loadWorkspace();$('message').textContent='Ready-for-review request recorded. Facts remain unverified.';});
  document.body.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;const d=b.dataset;run(async()=>{
    if(d.download)await prepareDownload([d.download],false);
    if(d.import){b.disabled=true;try{const result=await api(`/versions/${d.import}/import`,'POST',{});await loadWorkspace();$('message').textContent=`${result.inserted} unreviewed candidate fields imported. ${result.skipped} already present. Open Data preview and review.`;focusSource(d.import);}finally{b.disabled=false;}}
    if(d.preview)focusSource(d.preview);
    if(d.pdfText){const result=await api(`/versions/${d.pdfText}/text`);$('pdf-text-content').innerHTML=result.warnings.map(w=>`<p>${esc(w)}</p>`).join('')+result.pages.map(p=>`<h3>Page ${p.page}</h3><pre>${esc(p.text)}</pre>`).join('');$('pdf-text-dialog').showModal();}
    if(d.metadata){editingDocument=d.metadata;const doc=workspace.documents.find(x=>x.id===editingDocument);const f=$('metadata-form');f.elements.categoryIds.value=doc.categoryIds.join(', ');f.elements.reportingPeriod.value=doc.reportingPeriod;f.elements.coverage.value=doc.coverage;f.elements.notes.value=doc.notes;$('metadata-properties').innerHTML=workspace.properties.map(p=>`<label class="check"><input type="checkbox" name="propertyIds" value="${p.id}" ${doc.propertyIds.includes(p.id)?'checked':''}>${esc(p.name)}</label>`).join('');$('metadata-error').textContent='';$('metadata-dialog').showModal();}
    if(d.unavailable){const note=prompt('Describe the privacy concern or withdrawn source access without adding personal information.');if(note){await api(`/versions/${d.unavailable}/unavailable`,'POST',{state:'Unavailable',note});await loadWorkspace();}}
    if(d.reviewVersion){const state=prompt('Context validation: Verified, Qualified or Needs clarification','Verified');const note=state&&prompt('Confirm category, period, property links and limitations. Extracted facts need separate review.');if(note){await api(`/versions/${d.reviewVersion}/validation`,'POST',{state,note});await loadWorkspace();}}
    if(d.rescan){await api(`/versions/${d.rescan}/rescan`,'POST',{});await loadWorkspace();}
    if(d.delete)openDeletion([d.delete]);
    if(d.correct)openFact(workspace.facts.find(f=>f.id===d.correct));
    if(d.reviewFact){const status=prompt('Review status: Verified, Qualified, Needs clarification, or Rejected','Verified');const reason=status&&prompt('Review rationale (required):');if(reason){await api(`/facts/${d.reviewFact}/review`,'POST',{status,reason});await loadWorkspace();}}
    if(d.respond||d.resolve){const response=prompt(d.resolve?'Resolution rationale:':'Response or availability (Not available / Not applicable / Will provide later):');if(response){await api(`/issues/${d.respond||d.resolve}/response`,'POST',{response,resolve:!!d.resolve,availability:document.querySelector(`[data-availability="${d.respond||d.resolve}"]`)?.value||"Not stated"});await loadWorkspace();}}
    if(d.validate){const decision=confirm('Confirm this snapshot’s factual inputs? Choose Cancel to request corrections.')?'Facts confirmed':'Corrections requested';const note=prompt('Record the factual sign-off scope or requested corrections:');if(note){const authorizePublication=decision==='Facts confirmed'&&confirm('Also authorize IREI to publish the separately reviewed report to your organization?');await api('/snapshots/validate','POST',{snapshotId:d.validate,decision,note,authorizePublication});await loadWorkspace();}}
    if(d.publish){await api(`/snapshots/${d.publish}/publish`,'POST',{});await loadWorkspace();}
    if(d.snapshot){const data=await api(`/snapshots/${d.snapshot}`);const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='internal-analytical-snapshot.json';a.click();URL.revokeObjectURL(url);}
    if(d.revoke&&confirm('Revoke this user’s organization access and invalidate existing sessions?')){await api(`/tenants/${selectedTenant}/users/${d.revoke}`,'DELETE');await listUsers();}
  });});
  let deletionTargets=[], folderDeletion=null;
  function fileLabel(v){return [v.folder,v.name].filter(Boolean).join('/')+' · Version '+v.number;}
  function openDeletion(ids,roots=[]){
    if(!ids.length&&!roots.length)return;
    folderDeletion=null;
    if(roots.length){
      const inside=path=>roots.some(root=>path===root||path.startsWith(root+'/'));
      const docs=new Set(workspace.documents.filter(d=>d.scopeId===scope()&&d.sourceMode==='TemporaryUpload').map(d=>d.id));
      const containedIds=workspace.versions.filter(v=>!v.deletedAt&&docs.has(v.documentId)&&inside(v.folder||'')).map(v=>v.id);
      const folderPaths=workspace.folders.filter(f=>f.scopeId===scope()&&inside(f.path)).map(f=>f.path);
      folderDeletion={scopeId:scope(),roots,folderPaths,containedIds,extraIds:ids};
      ids=[...new Set([...ids,...containedIds])];
    }
    const versions=new Map(workspace.versions.map(v=>[v.id,v]));
    deletionTargets=ids.map(id=>versions.get(id));
    const form=$('file-delete-form');form.reset();
    $('file-delete-target').innerHTML=roots.map(path=>`<li>Folder: ${esc(path)} (including all subfolders)</li>`).join('')+deletionTargets.map(v=>`<li>${esc(fileLabel(v))}</li>`).join('');
    const label=roots.length?`Delete ${roots.length} selected folder(s) and ${ids.length} file version(s)`:isAdmin()?(ids.length===1?'Delete file':`Delete ${ids.length} file versions`):'Request deletion';
    $('file-delete-title').textContent=label;$('file-delete-submit').textContent=label;
    $('file-delete-policy').hidden=!isAdmin();form.elements.policy.required=isAdmin();
    $('file-delete-description').textContent=isAdmin()?'Each selected version will be removed from Files. Receipts and frozen snapshots are retained.':'An IREI administrator will review your request. Track each file in Questions.';
    const missing=missingDeletionSettings();
    $('file-delete-error').textContent=missing.length?'Before deleting files, update this organization’s source custody and retention agreement. '+missing.join(' '):'';
    $('open-deletion-policy').hidden=!missing.length;
    $('file-delete-submit').disabled=missing.length>0;
    $('file-delete-dialog').showModal();
  }
  function missingDeletionSettings(){
    const missing=[];
    if(isAdmin()){
      const policy=workspace.organization.policy;
      if(!policy.agreementReference?.trim())missing.push('Enter the agreement reference.');
      if(!policy.backupReviewed)missing.push('Confirm that backups and deletion obligations have been reviewed.');
    }
    return missing;
  }
  $('open-deletion-policy').onclick=()=>{
    $('file-delete-dialog').close();
    showTab('administration');
    const form=$('policy-form');form.closest('details').open=true;
    const field=workspace.organization.policy.agreementReference?.trim()?'backupReviewed':'agreementReference';
    form.elements[field].focus();
  };
  $('file-delete-form').onsubmit=async e=>{
    e.preventDefault();
    const form=e.target, admin=isAdmin(), reason=form.elements.reason.value.trim();
    if(missingDeletionSettings().length)return;
    if(!reason){$('file-delete-error').textContent='Enter a reason.';return;}
    const dialog=$('file-delete-dialog'), button=$('file-delete-submit'), cancel=form.querySelector('[data-close]');
    button.disabled=true;cancel.disabled=true;dialog.oncancel=event=>event.preventDefault();
    const errors=new Map(), failed=[];
    try {
      const body=admin?{reason,authorized:form.elements.policy.checked,backupAndRetrievalReviewed:form.elements.policy.checked}:{state:'Requested',note:reason};
      if(folderDeletion){
        await api(`/tenants/${selectedTenant}/folders/delete`,'POST',{...folderDeletion,confirmation:body});
        dialog.close();await loadWorkspace();$('message').textContent='Selected folders and file versions deleted.';return;
      }
      for(const [index,v] of deletionTargets.entries()){
        $('file-delete-error').textContent=`Processing ${index+1} of ${deletionTargets.length}`;
        try{await api(`/versions/${v.id}/${admin?'delete':'deletion-request'}`,'POST',body);}
        catch(err){failed.push(v);errors.set(err.message,(errors.get(err.message)||0)+1);}
      }
      const completed=deletionTargets.length-failed.length;
      deletionTargets=failed;
      $('message').textContent=admin?`${completed} file versions deleted.`:`Deletion requested for ${completed} file versions.`;
      $('file-delete-error').textContent=errors.size?`${completed} completed. ${Array.from(errors,([reason,count])=>count+' affected: '+reason).join(' ')}`:'';
      if(failed.length){
        $('file-delete-target').innerHTML=failed.map(v=>`<li>${esc(fileLabel(v))}</li>`).join('');
        button.textContent='Retry remaining files';$('file-delete-title').textContent='Files needing attention';
      }else dialog.close();
      await loadWorkspace();
    }catch(err){$('file-delete-error').textContent=err.message;$('message').textContent=err.message;}
    finally{button.disabled=false;cancel.disabled=false;dialog.oncancel=null;}
  };
  $('metadata-form').onsubmit=async e=>{e.preventDefault();try{const data=formData(e.target);data.categoryIds=split(data.categoryIds);data.propertyIds=new FormData(e.target).getAll('propertyIds');await api(`/documents/${editingDocument}`,'PUT',data);$('metadata-dialog').close();await loadWorkspace();}catch(err){$('metadata-error').textContent=err.message;}};
  function openFact(prior){const form=$('fact-form');form.reset();if(prior){for(const key of ['documentVersionId','propertyId','metricCode','value','textValue','unit','currency','period','asOfDate','basis','locator','certainty'])if(form.elements[key])form.elements[key].value=prior[key]??'';form.elements.supersedesId.value=prior.id;}else form.elements.supersedesId.value='';$('fact-error').textContent='';$('fact-dialog').showModal();}
  $('add-fact').onclick=()=>openFact();$('fact-form').onsubmit=async e=>{e.preventDefault();try{const data=formData(e.target);data.value=data.value===''?null:data.value;data.supersedesId=data.supersedesId||null;if(data.supersedesId){const prior=workspace.facts.find(f=>f.id===data.supersedesId);data.suggestedProperty='';data.sourceLabel=prior?.sourceLabel||'';}await api(`/tenants/${selectedTenant}/facts`,'POST',data);$('fact-dialog').close();await loadWorkspace();}catch(err){$('fact-error').textContent=err.message;}};
  $('archive').onclick=()=>run(async()=>{
    const folders=[...$('subfolders').querySelectorAll('[data-folder-check]:checked')].map(box=>box.value);
    const selected=new Set([...$('document-table').querySelectorAll('.source-check:checked')].map(box=>box.value));
    const files=workspace.versions.filter(v=>selected.has(v.id) && !folders.some(path=>v.folder===path || v.folder?.startsWith(path+'/')));
    for(const path of folders)await downloadFolder(path);
    if(files.length)await prepareDownload(files.map(v=>v.id),true);
  });
  $('register').onclick=()=>run(()=>download(`/tenants/${selectedTenant}/register.csv`,'evidence-register.csv'));$('export-facts').onclick=()=>run(()=>download(`/tenants/${selectedTenant}/facts.csv`,'validated-stage1-data.csv'));
  $('reference').onsubmit=e=>{e.preventDefault();run(async()=>{await api(`/tenants/${selectedTenant}/references`,'POST',{...formData(e.target),scope:scope()});e.target.reset();await loadWorkspace();});};
  $('property-form').onsubmit=e=>{e.preventDefault();run(async()=>{await api(`/tenants/${selectedTenant}/properties`,'POST',{...formData(e.target),scopeId:scope()});e.target.reset();await loadWorkspace();});};
  $('issue-form').onsubmit=e=>{e.preventDefault();run(async()=>{await api(`/tenants/${selectedTenant}/issues`,'POST',{...formData(e.target),scopeId:scope()});e.target.reset();await loadWorkspace();});};
  $('snapshot-form').onsubmit=e=>{e.preventDefault();run(async()=>{const data=formData(e.target);data.facts=new FormData(e.target).getAll('factIds').map(id=>({id}));await api(`/tenants/${selectedTenant}/snapshots`,'POST',data);await loadWorkspace();});};
  $('tenant-form').onsubmit=e=>{e.preventDefault();run(async()=>{const data=formData(e.target);data.scopeIds=split(data.scopeIds);data.representativeSample=e.target.elements.representativeSample.checked;const t=await api('/tenants','POST',data);selectedTenant=t.id;e.target.reset();await refreshSession();showTab('administration');});};
  $('invite-form').onsubmit=e=>{e.preventDefault();run(async()=>{const data=formData(e.target);data.scopes=split(data.scopes);data.tenantId=selectedTenant;const result=await api('/invitations','POST',data);$('invite-result').textContent=`Deliver through your approved private channel:\n${location.origin}${location.pathname}#invite=${result.token}\nExpires: ${result.expires}`;});};
  $('policy-form').onsubmit=e=>{e.preventDefault();run(async()=>{const data=formData(e.target);for(const key of ['writtenAuthority','securityApproved','backupReviewed','clientPreservesExactVersions'])data[key]=e.target.elements[key].checked;data.sourceRetentionDays=Number(data.sourceRetentionDays);data.derivedRetentionDays=Number(data.derivedRetentionDays);await api(`/tenants/${selectedTenant}/policy`,'PUT',data);await loadWorkspace();$('message').textContent='Policy and responsible administrator recorded.';});};
  async function listUsers(){const users=await api(`/tenants/${selectedTenant}/users`);$('users').innerHTML=users.map(u=>`<p>${esc(u.email)} · ${esc(u.role)} · ${esc(u.memberships.map(m=>m.scopes.join(', ')).join('; '))} <button data-revoke="${u.id}">Revoke organization access</button></p>`).join('');}
  $('list-users').onclick=()=>run(listUsers);$('audit').onclick=()=>run(async()=>{$('audit-result').textContent=JSON.stringify(await api(`/tenants/${selectedTenant}/audit`),null,2);});

  function focusSource(id){$('fact-source').value=id;const facts=workspace.facts.filter(f=>f.documentVersionId===id&&!['Rejected','Superseded'].includes(f.status));if(facts.length){$('fact-period').value=facts[0].period;$('fact-property').value=facts[0].propertyId||facts[0].suggestedProperty||'__org';}factPage=0;showTab('data');renderFacts();}
  async function extractReady(){
    const sources=workspace.versions.filter(v=>v.processing==='Accepted'&&!v.deletedAt&&['.xlsx','.csv','.pdf'].includes(v.extension)&&!v.extraction);
    let done=0;const errors=[];for(const v of sources){$('message').textContent=`Extracting ${done+1} of ${sources.length}: ${v.name}`;try{await api(`/versions/${v.id}/import`,'POST',{});done++;}catch(e){errors.push(`${v.name}: ${e.message}`);}}
    await loadWorkspace();showTab('data');$('message').textContent=`${done} documents extracted. Preview data before verification.`+(errors.length?'\n'+errors.join('\n'):'');
  }
  $('upload-main').onclick=()=>{openUpload('');$('upload-files').click();};
  $('extract-all').onclick=$('extract-data').onclick=()=>run(async()=>{const buttons=[$('extract-all'),$('extract-data')];buttons.forEach(b=>b.disabled=true);try{await extractReady();}finally{buttons.forEach(b=>b.disabled=false);}});
  let assessmentToken='',contextAllMode=false,contextToken='',bulkPlan,bulkFilter;
  const currentFilter=()=>({source:$('fact-source').value,property:$('fact-property').value,period:$('fact-period').value,status:$('fact-status').value,search:$('fact-search').value});
  const reasonsHtml=reasons=>'<ul>'+Object.entries(reasons).map(([reason,n])=>`<li>${n}: ${esc(reason)}</li>`).join('')+'</ul>';
  let guidedPlan=null,guidedFilter=null;
  const groupKey=f=>f.propertyId||f.suggestedProperty||'__org';
  const currentRecords=()=>workspace.facts.filter(f=>!['Rejected','Superseded'].includes(f.status));
  function assessmentSources(){
    $('assessment-sources').innerHTML=workspace.versions.filter(v=>currentRecords().some(f=>f.documentVersionId===v.id)).map(v=>{const rows=currentRecords().filter(f=>f.documentVersionId===v.id);return `<label class="check"><input type="checkbox" name="sourceVersionIds" value="${esc(v.id)}" ${v.id===$('assessment-source').value?'checked':''}>${esc(v.name)} · ${rows.filter(f=>f.status==='Verified').length} reviewed / ${rows.length} records</label>`;}).join('');
  }
  function resetAssessmentPreview(){assessmentToken='';guidedPlan=null;$('assessment-verify').hidden=true;$('assessment-preparation').innerHTML='';$('assessment-preview').innerHTML='';$('assessment-error').textContent='';$('assessment-submit').textContent='Preview assessment inputs';}
  function assessmentGroups(){
    $('assessment-form').elements.confirmed.checked=false;
    const rows=currentRecords().filter(f=>f.documentVersionId===$('assessment-source').value);
    options($('assessment-group'),[...new Set(rows.map(groupKey))].map(id=>({id,name:id==='__org'?(rows.filter(f=>groupKey(f)===id).every(f=>f.unit!=='Unconfirmed')?'Organization-wide / combined totals':'Organization or property not yet confirmed'):workspace.properties.find(p=>p.id===id)?.name||id})),'Choose a summary sheet or property');
    if([...new Set(rows.map(groupKey))].length===1)$('assessment-group').value=groupKey(rows[0]);
    else if(rows.some(f=>groupKey(f)===$('fact-property').value))$('assessment-group').value=$('fact-property').value;
    assessmentSources();assessmentPeriods();
  }
  function assessmentPeriods(){
    $('assessment-form').elements.confirmed.checked=false;
    const rows=currentRecords().filter(f=>f.documentVersionId===$('assessment-source').value&&groupKey(f)===$('assessment-group').value);
    options($('assessment-source-period'),[...new Set(rows.map(f=>f.period))].sort().map(p=>({id:p||'__missing',name:p||'Period missing — enter the confirmed fiscal year below'})),'Choose a source period');
    if(new Set(rows.map(f=>f.period)).size===1)$('assessment-source-period').value=rows[0].period||'__missing';
    else if(rows.some(f=>f.period===$('fact-period').value)&&$('fact-period').value)$('assessment-source-period').value=$('fact-period').value;
    assessmentSample();
  }
  function assessmentSample(){
    $('assessment-form').elements.confirmed.checked=false;
    resetAssessmentPreview();const selectedPeriod=$('assessment-source-period').value;
    const rows=currentRecords().filter(f=>f.documentVersionId===$('assessment-source').value&&groupKey(f)===$('assessment-group').value&&(f.period||'__missing')===selectedPeriod);
    const verified=rows.filter(f=>f.status==='Verified');
    $('assessment-readiness').textContent=rows.length?`${rows.length} records in this group · ${verified.length} already verified. Confirm the shared information below once; you do not need to open each record.`:'Choose a file, summary/property and source period to begin.';
    $('assessment-sample').innerHTML=rows.length?`<table><thead><tr><th>Source label</th><th>Printed value</th><th>Source location</th><th>Review</th></tr></thead><tbody>${rows.slice(0,40).map(f=>`<tr><td>${esc(f.sourceLabel||metrics.find(m=>m.code===f.metricCode)?.label||f.metricCode)}</td><td>${esc(f.originalValue||(f.value??f.textValue))}</td><td>${esc(f.locator)}</td><td>${esc(f.status)}</td></tr>`).join('')}</tbody></table><p>Showing ${Math.min(40,rows.length)} of ${rows.length}; the group action covers all ${rows.length}.</p>`:'';
    const form=$('assessment-form');const bases=[...new Set(verified.map(f=>f.basis))];if(bases.length===1)form.elements.basis.value=bases[0];
    if(/^20\d{2}-20\d{2}$/.test(selectedPeriod))form.elements.currentYear.value=selectedPeriod;
    if(verified.length===rows.length&&rows.length)$('assessment-property').value=rows[0].propertyId||'__org';
    $('assessment-prepare').disabled=!rows.length;
  }
  $('go-v4').onclick=()=>run(async()=>{
    $('assessment-form').reset();resetAssessmentPreview();$('assessment-dialog').showModal();
    const versions=workspace.versions.filter(v=>currentRecords().some(f=>f.documentVersionId===v.id));
    options($('assessment-source'),versions.map(v=>({id:v.id,name:v.name})),'Choose a financial source file');
    if(versions.some(v=>v.id===$('fact-source').value))$('assessment-source').value=$('fact-source').value;else if(versions.length===1)$('assessment-source').value=versions[0].id;
    options($('assessment-property'),[{id:'__org',name:'Portfolio-wide totals'},...workspace.properties.map(p=>({id:p.id,name:p.name}))],'Choose organization-wide totals or a property');
    assessmentGroups();
    if(!versions.length)$('assessment-readiness').textContent='No extracted records yet. Upload and extract a financial workbook or searchable PDF first.';
  });
  $('assessment-source').onchange=assessmentGroups;$('assessment-group').onchange=assessmentPeriods;$('assessment-source-period').onchange=assessmentSample;
  $('assessment-form').oninput=e=>{resetAssessmentPreview();if(!['confirmed','reason'].includes(e.target.name))$('assessment-form').elements.confirmed.checked=false;};
  function assessmentInput(){const form=$('assessment-form'),d=formData(form);d.sourceVersionIds=[...form.querySelectorAll('[name=sourceVersionIds]:checked')].map(x=>x.value);d.targetCoverage=d.targetCoverage===''?null:Number(d.targetCoverage);d.confirmed=form.elements.confirmed.checked;d.token=assessmentToken;return d;}
  function checkGroupInputs(){const form=$('assessment-form');if(!$('assessment-source').value||!$('assessment-group').value||!$('assessment-source-period').value)throw Error('Choose a source file, summary/property and source period.');if(!$('assessment-property').value||!form.elements.basis.value)throw Error('Choose what these figures describe and whether they are actuals, a budget or a projection.');if(!form.elements.currentYear.reportValidity()||!form.elements.reason.reportValidity()||!form.elements.confirmed.reportValidity())throw Error('Complete the fiscal year, review note and confirmation above.');return assessmentInput();}
  async function previewAssessment(){const p=await api(`/tenants/${selectedTenant}/assessments/preview`,'POST',assessmentInput());assessmentToken=p.token;$('assessment-preview').innerHTML=`<p><b>${p.eligible} verified inputs will be used</b> · ${p.excluded} excluded</p><p>Fiscal years: ${esc(p.years.join(', '))||'None'}</p><ul>${p.warnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul>`;$('assessment-submit').textContent=p.eligible?'Create draft assessment and report':'No usable inputs — prepare a source group above';return p;}
  $('assessment-prepare').onclick=async()=>{
    const button=$('assessment-prepare');button.disabled=true;$('assessment-error').textContent='';
    try{const d=checkGroupInputs();resetAssessmentPreview();const source=$('assessment-source').value,group=$('assessment-group').value,period=$('assessment-source-period').value;
      const rows=currentRecords().filter(f=>f.documentVersionId===source&&groupKey(f)===group&&(f.period||'__missing')===period);
      const targetProperty=$('assessment-property').value==='__org'?'':$('assessment-property').value;
      if(rows.some(f=>f.unit!=='Unconfirmed'&&!f.suggestedProperty&&f.basis!=='Unconfirmed'&&(f.propertyId!==targetProperty||f.period!==d.currentYear||f.basis!==d.basis||(f.unit==='Currency'&&f.currency!==d.currency))))throw Error('Some records already have different confirmed details. Use their existing property, year, basis and currency, or propose a source-linked correction. This step does not overwrite confirmed information.');
      if(rows.some(f=>f.status!=='Verified')){
        const context={filter:{source,property:group,period},propertyId:$('assessment-property').value==='__org'?'':$('assessment-property').value,basis:d.basis,currency:d.currency,scale:Number(d.guidedScale),periodOverride:d.currentYear,yearConvention:'Keep ranges',reason:d.reason,confirmed:d.confirmed,token:''};
        $('assessment-preparation').textContent='Confirming the shared information for this group…';const p=await api(`/tenants/${selectedTenant}/facts/context-all`,'POST',context);const updated=await api(`/tenants/${selectedTenant}/facts/context-all`,'POST',{...context,token:p.token});
        $('assessment-preparation').innerHTML=`<p>${updated.updated} records received confirmed context.</p>`+reasonsHtml(updated.blocked);await loadWorkspace();$('fact-source').value=source;$('fact-property').value=$('assessment-property').value;$('fact-period').value=d.currentYear;$('fact-status').value='';$('fact-search').value='';factPage=0;renderFacts();
      }
      guidedFilter={source,property:$('assessment-property').value,period:d.currentYear};guidedPlan=await api(`/tenants/${selectedTenant}/facts/review-all/preview`,'POST',guidedFilter);
      $('assessment-preparation').innerHTML+=`<p><b>${guidedPlan.eligible} records can be reviewed together.</b> ${guidedPlan.blocked} unchanged or requiring attention.</p>`+reasonsHtml(guidedPlan.reasons);
      $('assessment-verify').textContent=`Confirm review of ${guidedPlan.eligible} eligible records`;$('assessment-verify').hidden=!guidedPlan.eligible;
      if(!guidedPlan.eligible)await previewAssessment();
    }catch(err){$('assessment-error').textContent=err.message;}finally{button.disabled=false;}
  };
  $('assessment-verify').onclick=async()=>{const button=$('assessment-verify');button.disabled=true;try{if(!guidedPlan)throw Error('Check and prepare the source group again after changing its information.');const d=checkGroupInputs();const p=await api(`/tenants/${selectedTenant}/facts/review-all`,'POST',{filter:guidedFilter,reason:d.reason,confirmed:d.confirmed,token:guidedPlan.token});await loadWorkspace();button.hidden=true;$('assessment-preparation').innerHTML=`<p><b>${p.eligible} records reviewed together.</b> ${p.blocked} records unchanged. You can now create the draft assessment and report.</p>`+reasonsHtml(p.reasons);assessmentSources();await previewAssessment();}catch(err){$('assessment-error').textContent=err.message;}finally{button.disabled=false;}};
  $('assessment-form').addEventListener('invalid',e=>{$('assessment-error').textContent=`Complete “${e.target.closest('label')?.textContent.trim()||'the required field'}” before continuing.`;},true);
  $('assessment-form').onsubmit=async e=>{e.preventDefault();const button=$('assessment-submit');button.disabled=true;try{if(!assessmentToken){const p=await previewAssessment();if(!p.eligible)$('assessment-error').textContent='Prepare and review one source group above first. The draft can include missing data, but it needs at least one usable input.';}else{const a=await api(`/tenants/${selectedTenant}/assessments`,'POST',assessmentInput());location.href=a.url;}}catch(err){$('assessment-error').textContent=err.message;}finally{button.disabled=false;}};
  $('review-all').onclick=()=>run(async()=>{
    bulkFilter=currentFilter();bulkPlan=await api(`/tenants/${selectedTenant}/facts/review-all/preview`,'POST',bulkFilter);$('review-all-form').reset();$('review-all-error').textContent='';
    $('review-all-preview').innerHTML=`<p><b>${bulkPlan.matched} matching records · ${bulkPlan.eligible} eligible for verification · ${bulkPlan.blocked} unchanged</b></p>`+reasonsHtml(bulkPlan.reasons)+`<details><summary>Examples requiring attention</summary>${bulkPlan.examples.map(x=>`<p>${esc(x.metricCode)} · ${esc(x.locator)}: ${esc(x.reason)}</p>`).join('')}</details>`;
    $('review-all-form').querySelector('button').disabled=!bulkPlan.eligible;$('review-all-dialog').showModal();
  });
  $('review-all-form').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;try{
    const p=await api(`/tenants/${selectedTenant}/facts/review-all`,'POST',{filter:bulkFilter,reason:e.target.elements.reason.value,confirmed:e.target.elements.confirmed.checked,token:bulkPlan.token});
    await loadWorkspace();$('review-all-dialog').close();$('message').textContent=`${p.eligible} records verified together. ${p.blocked} records unchanged; review the blocked-reason summary before creating an assessment.`;
  }catch(err){$('review-all-error').textContent=err.message;}finally{b.disabled=false;}};
  $('context-all').onclick=()=>run(async()=>{
    if(!$('fact-source').value||!$('fact-property').value)throw Error('Choose one source file and proposed property/sheet first. Leave period empty to cover every fiscal year in that group.');
    contextAllMode=true;contextToken='';bulkFilter=currentFilter();$('context-form').reset();$('context-form').elements.period.value='';$('context-form').elements.propertyId.value=workspace.properties.some(p=>p.id===$('fact-property').value)?$('fact-property').value:'';
    $('context-form').querySelector('h2').textContent='Confirm context for all matching records';$('context-selection').textContent=`${filteredFacts().filter(f=>f.status!=='Verified').length} unverified matching records across every page. Choose the property explicitly. Empty period retains each row’s fiscal period. Basis and monetary scale apply to this whole group; filter a period if they differ by year.`;
    $('context-preview').textContent='';$('context-error').textContent='';$('context-form').querySelector('button').textContent='Preview context group';$('context-dialog').showModal();
  });
  $('context-form').oninput=()=>{contextToken='';$('context-preview').textContent='';$('context-form').querySelector('button').textContent=contextAllMode?'Preview context group':'Save context corrections';};
  $('draft-export').onclick=()=>run(()=>download(`/tenants/${selectedTenant}/draft.csv`,'draft-unreviewed-stage1-data.csv'));
  for(const id of ['fact-source','fact-property','fact-period','fact-status','fact-search'])$(id).oninput=()=>{factPage=0;renderFacts();};
  $('facts-prev').onclick=()=>{factPage--;renderFacts();};$('facts-next').onclick=()=>{factPage++;renderFacts();};
  $('select-facts').onclick=()=>document.querySelectorAll('.fact-check').forEach(c=>c.checked=true);
  const selectedFacts=()=>[...document.querySelectorAll('.fact-check:checked')].map(c=>c.value);
  let contextFactIds=[],reviewFactIds=[];
  $('review-facts').onclick=()=>run(async()=>{reviewFactIds=selectedFacts();if(!reviewFactIds.length)throw Error('Select facts first.');$('batch-review-form').reset();$('review-selection').textContent=`${reviewFactIds.length} selected facts`;$('batch-review-error').textContent='';$('batch-review-dialog').showModal();});
  $('batch-review-form').onsubmit=async e=>{e.preventDefault();const button=e.target.querySelector('button');button.disabled=true;try{await api(`/tenants/${selectedTenant}/facts/review-selected`,'POST',{...formData(e.target),factIds:reviewFactIds,confirmed:e.target.elements.confirmed.checked});await loadWorkspace();$('batch-review-dialog').close();$('message').textContent=`Review recorded for ${reviewFactIds.length} facts.`;}catch(err){$('batch-review-error').textContent=err.message;}finally{button.disabled=false;}};
  $('context-facts').onclick=()=>run(async()=>{contextAllMode=false;contextToken='';$('context-preview').textContent='';$('context-form').querySelector('h2').textContent='Confirm context for selected facts';$('context-form').querySelector('button').textContent='Save context corrections';contextFactIds=selectedFacts();if(!contextFactIds.length)throw Error('Select facts first.');$('context-form').reset();$('context-form').elements.period.value=$('fact-period').value;$('context-selection').textContent=`${contextFactIds.length} selected facts`;$('context-error').textContent='';$('context-dialog').showModal();});
  $('context-form').onsubmit=async e=>{e.preventDefault();const button=e.target.querySelector('button');button.disabled=true;try{const data=formData(e.target);data.factIds=contextFactIds;data.scale=Number(data.scale);data.confirmed=e.target.elements.confirmed.checked;if(contextAllMode){const p=await api(`/tenants/${selectedTenant}/facts/context-all`,'POST',{...data,filter:bulkFilter,periodOverride:data.period,token:contextToken});if(!contextToken){contextToken=p.token;$('context-preview').textContent=`${p.matched} records will be checked. Invalid fiscal periods or values will remain unchanged. Confirm again to save context corrections.`;button.textContent='Confirm and save group context';return;}$('message').textContent=`Context saved for ${p.updated} records. Unchanged: ${Object.entries(p.blocked).map(([k,n])=>`${n}: ${k}`).join('; ')||'None'}`;}else await api(`/tenants/${selectedTenant}/facts/context-selected`,'POST',data);await loadWorkspace();$('fact-period').value=data.period;$('fact-property').value=data.propertyId||'__org';renderFacts();$('context-dialog').close();if(!contextAllMode)$('message').textContent=`Context recorded for ${contextFactIds.length} facts. Review them before verification.`;}catch(err){$('context-error').textContent=err.message;}finally{button.disabled=false;}};

  $('issue-source').onchange=$('issue-history').onchange=()=>{issuePage=0;renderIssues();};$('issues-prev').onclick=()=>{issuePage--;renderIssues();};$('issues-next').onclick=()=>{issuePage++;renderIssues();};
  const invite=new URLSearchParams(location.hash.slice(1)).get('invite');if(invite){$('accept').elements.token.value=invite;$('invitation').open=true;history.replaceState(null,'',location.pathname);}
  run(refreshSession);
})();
