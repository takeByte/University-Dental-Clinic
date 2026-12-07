const assert = require('node:assert');
const http = require('node:http');
const app = require('../server.js');
const { db: database } = require('../backend/db.js');

let server;
let baseUrl;

function request(method, path, data = null, token = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const options = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: {
        'Content-Type': 'application/json'
      }
    };
    if (token) options.headers['Authorization'] = `Bearer ${token}`;

    const req = http.request(options, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({ status: res.statusCode, data: json, raw: body });
      });
    });
    req.on('error', reject);
    if (data) req.write(JSON.stringify(data));
    req.end();
  });
}

async function runTests() {
  console.log('--- Starting API & Persistence Automated Test Suite ---');

  // Start test server on dynamic port
  await new Promise(resolve => {
    server = app.listen(0, () => {
      const port = server.address().port;
      baseUrl = `http://localhost:${port}`;
      console.log(`Test server running at ${baseUrl}`);
      resolve();
    });
  });

  try {
    // 1. Test Login with Valid Staff Credentials
    console.log('1. Testing staff login...');
    const staffLogin = await request('POST', '/api/auth/login', { username: 'ana.villanueva', password: 'password123' });
    assert.strictEqual(staffLogin.status, 200, 'Staff login failed');
    assert(staffLogin.data.token, 'Token missing in login response');
    assert.strictEqual(staffLogin.data.user.role, 'staff', 'Role should be staff');
    const staffToken = staffLogin.data.token;
    console.log('   ✓ Staff login passed');

    // 2. Test Login with Invalid Password
    console.log('2. Testing invalid login rejection...');
    const badLogin = await request('POST', '/api/auth/login', { username: 'ana.villanueva', password: 'wrongpassword' });
    assert.strictEqual(badLogin.status, 401, 'Should reject invalid password with 401');
    console.log('   ✓ Invalid login rejected as expected');

    // 3. Test Dentist Login
    console.log('3. Testing dentist login...');
    const dentistLogin = await request('POST', '/api/auth/login', { username: 'ramon.cruz', password: 'password123' });
    assert.strictEqual(dentistLogin.status, 200);
    assert.strictEqual(dentistLogin.data.user.role, 'dentist');
    const dentistToken = dentistLogin.data.token;
    console.log('   ✓ Dentist login passed');

    // 4. Test Patient Login
    console.log('4. Testing patient login...');
    const patientLogin = await request('POST', '/api/auth/login', { username: 'maria.santos@univ.example', password: 'password123' });
    assert.strictEqual(patientLogin.status, 200);
    assert.strictEqual(patientLogin.data.user.role, 'patient');
    const patientToken = patientLogin.data.token;
    console.log('   ✓ Patient login passed');

    // 5. Medicine inventory: add, restock, dispense via visit, and stock guard
    console.log('5. Testing medicine inventory and dispensing...');
    const invList = await request('GET', '/api/inventory', null, staffToken);
    assert.strictEqual(invList.status, 200);
    assert(Array.isArray(invList.data.medicines), 'Inventory list must be an array');
    assert(invList.data.medicines.length > 0, 'Seeded inventory should not be empty');

    const patientInventoryAccess = await request('GET', '/api/inventory', null, patientToken);
    assert.strictEqual(patientInventoryAccess.status, 403, 'Patients must not access the inventory');

    const testMedName = 'Test Medicine ' + Date.now();
    const added = await request('POST', '/api/inventory', {
      name: testMedName,
      strength: '250 mg',
      form: 'Tablet',
      unit: 'tablet',
      quantity: 20,
      reorder_level: 5
    }, staffToken);
    assert.strictEqual(added.status, 201, 'Medicine should be created');
    const testMedId = added.data.id;

    const restock = await request('POST', `/api/inventory/${testMedId}/restock`, { quantity: 10 }, staffToken);
    assert.strictEqual(restock.status, 200);
    assert.strictEqual(restock.data.quantity, 30, 'Restock should increase quantity');

    const overDispense = await request('POST', '/api/visits', {
      patient_id: 'p1',
      date: '2026-09-20',
      source: 'Walk-in',
      services: [],
      medicines: [{ medicine_id: testMedId, quantity: 999 }]
    }, staffToken);
    assert.strictEqual(overDispense.status, 400, 'Should reject dispensing more than available stock');

    const dispenseVisit = await request('POST', '/api/visits', {
      patient_id: 'p1',
      date: '2026-09-20',
      source: 'Walk-in',
      services: [],
      medicines: [{ medicine_id: testMedId, quantity: 4 }]
    }, staffToken);
    assert.strictEqual(dispenseVisit.status, 201, 'Visit with dispensed medicine should save');
    assert.strictEqual(dispenseVisit.data.dispensed, 1);
    const dispenseVisitId = dispenseVisit.data.id;

    const afterDispense = await request('GET', '/api/inventory', null, staffToken);
    const restocked = afterDispense.data.medicines.find(m => m.id === testMedId);
    assert.strictEqual(restocked.quantity, 26, 'Dispensing should deduct stock');

    const patientDetails = await request('GET', '/api/patients/p1', null, staffToken);
    assert(patientDetails.data.dispenses.some(d => d.medicine_id === testMedId && d.quantity === 4), 'Dispense should appear on the patient chart');

    const medLogs = await request('GET', `/api/inventory/logs?medicine_id=${testMedId}`, null, staffToken);
    assert.strictEqual(medLogs.status, 200);
    assert(medLogs.data.logs.some(l => l.reason === 'dispense' && l.change_qty === -4), 'Dispense should be recorded in the stock ledger');

    const deleteVisit = await request('DELETE', `/api/visits/${dispenseVisitId}`, null, staffToken);
    assert.strictEqual(deleteVisit.status, 405, 'Visit records must not be deletable');

    // Clean up test inventory rows and the test visit
    database.prepare('DELETE FROM medicine_dispenses WHERE medicine_id = ?;').run(testMedId);
    database.prepare('DELETE FROM inventory_logs WHERE medicine_id = ?;').run(testMedId);
    database.prepare('DELETE FROM medicines WHERE id = ?;').run(testMedId);
    database.prepare('DELETE FROM visits WHERE id = ?;').run(dispenseVisitId);
    console.log('   ✓ Inventory add/restock/dispense, stock guard, ledger and visit protection passed');

    // 6. Test Patients CRUD & Search
    console.log('6. Testing patients list and search...');
    const patList = await request('GET', '/api/patients?search=Santos', null, staffToken);
    assert.strictEqual(patList.status, 200);
    assert(patList.data.patients.length >= 1, 'Should find patient Maria Santos');
    for (const search of ['2024-01234', 'BS Nursing', '2nd year']) {
      const searchResult = await request('GET', `/api/patients?search=${encodeURIComponent(search)}`, null, staffToken);
      assert.strictEqual(searchResult.status, 200);
      assert(searchResult.data.patients.some(patient => patient.id === 'p1'), `Patient directory should find Maria by ${search}`);
    }
    const visitCourseSearch = await request('GET', '/api/visits?search=BS%20Nursing', null, staffToken);
    assert.strictEqual(visitCourseSearch.status, 200);
    assert(visitCourseSearch.data.visits.some(visit => visit.patient_id === 'p1'), 'Visits search should find a patient by course');
    const visitYearSearch = await request('GET', '/api/visits?search=2nd%20year', null, staffToken);
    assert.strictEqual(visitYearSearch.status, 200);
    assert(visitYearSearch.data.visits.some(visit => visit.patient_id === 'p1'), 'Visits search should find a patient by year level');
    console.log('   ✓ Patients query with search passed');

    // 7. Test Patient Details with History & Exams
    console.log('7. Testing patient comprehensive details...');
    const patDetails = await request('GET', '/api/patients/p1', null, staffToken);
    assert.strictEqual(patDetails.status, 200);
    assert.strictEqual(patDetails.data.patient.id, 'p1');
    assert(patDetails.data.history, 'Dental history must be present');
    assert(Array.isArray(patDetails.data.exams), 'Exams list must be present');
    console.log('   ✓ Patient full details retrieved');

    // 8. Test Dental History Update & Diff Logging
    console.log('8. Testing dental history update and audit diff log...');
    const updateHist = await request('PUT', '/api/patients/p1/history', {
      conditions: ['Asthma', 'Diabetes'],
      allergies: 'Latex',
      medications: 'Salbutamol inhaler',
      past_treatment: ['Cleaning', 'Filling', 'Extraction']
    }, patientToken);
    assert.strictEqual(updateHist.status, 200);

    const recheckPat = await request('GET', '/api/patients/p1', null, staffToken);
    assert.strictEqual(recheckPat.data.history.allergies, 'Latex');
    assert(recheckPat.data.historyLog.length > 0, 'History audit diff log should contain entries');
    console.log('   ✓ Dental history update and audit diff log verified');

    // 9. Test Dentist Exam & Tooth Chart Save
    console.log('9. Testing dentist exam & tooth chart save...');
    const examRes = await request('POST', '/api/exams', {
      patient_id: 'p1',
      teeth: { '16': 'filled', '36': 'decayed', '46': 'sound', '26': 'decayed' },
      gum: 'Mild inflammation',
      findings: 'Test examination cavity findings',
      needs: 'Filling for tooth 26'
    }, dentistToken);
    assert.strictEqual(examRes.status, 201);
    assert(examRes.data.id, 'Exam ID should be returned');
    console.log('   ✓ Dentist exam and tooth chart successfully stored');

    // 10. Test Appointments Booking, Slot Check, and Approval
    console.log('10. Testing appointment workflow: slot check -> booking -> approval...');
    const slots = await request('GET', '/api/appointments/slots?campus=main', null, staffToken);
    assert.strictEqual(slots.status, 200);

    const testDate = '2026-10-15';
    const testTime = '11:00';
    // Ensure slot is free for test
    const { db } = require('../db.js');
    db.prepare('DELETE FROM appointments WHERE campus_id = ? AND date = ? AND time = ?;').run('main', testDate, testTime);

    const newAppt = await request('POST', '/api/appointments', {
      patient_id: 'p1',
      campus_id: 'main',
      date: testDate,
      time: testTime,
      reason: 'Routine prophylaxis checkup'
    }, patientToken);
    assert.strictEqual(newAppt.status, 201);
    const apptId = newAppt.data.id;

    // Staff approve appointment
    const approveRes = await request('PUT', `/api/appointments/${apptId}/status`, { status: 'Approved' }, staffToken);
    assert.strictEqual(approveRes.status, 200);

    const checkAppt = await request('GET', `/api/appointments?patient_id=p1`, null, staffToken);
    const matched = checkAppt.data.appointments.find(a => a.id === apptId);
    assert.strictEqual(matched.status, 'Approved', 'Appointment should be approved in database');
    console.log('   ✓ Appointment booking and approval verified');

    // 11. Test Referral Progression
    console.log('11. Testing referral creation and lifecycle update...');
    const refRes = await request('POST', '/api/referrals', {
      patient_id: 'p1',
      referred_to: 'St. Jude Dental Surgery Unit',
      reason: 'Wisdom tooth evaluation'
    }, dentistToken);
    assert.strictEqual(refRes.status, 201);
    const refId = refRes.data.id;

    const refUpdate = await request('PUT', `/api/referrals/${refId}/stage`, { status: 'Contacted' }, staffToken);
    assert.strictEqual(refUpdate.status, 200);

    const refUpdateToCompleted = await request('PUT', `/api/referrals/${refId}/stage`, { status: 'Completed' }, staffToken);
    assert.strictEqual(refUpdateToCompleted.status, 200, 'Should allow selecting any referral stage');

    const refUpdateBackToReferred = await request('PUT', `/api/referrals/${refId}/stage`, { status: 'Referred' }, staffToken);
    assert.strictEqual(refUpdateBackToReferred.status, 200, 'Should allow returning to an earlier referral stage');

    const invalidRefStage = await request('PUT', `/api/referrals/${refId}/stage`, { status: 'Unknown' }, staffToken);
    assert.strictEqual(invalidRefStage.status, 400, 'Should reject invalid referral stages');

    const refList = await request('GET', '/api/referrals?patient_id=p1', null, staffToken);
    const myRef = refList.data.referrals.find(r => r.id === refId);
    assert.strictEqual(myRef.status, 'Referred');
    console.log('   ✓ Referral stages can be selected and invalid stages are rejected');

    // 12. Test Monthly Reports
    console.log('12. Testing monthly reports calculation...');
    const repRes = await request('GET', '/api/reports/monthly?month=2026-09&campus=main', null, staffToken);
    assert.strictEqual(repRes.status, 200);
    assert(repRes.data.reports.main, 'Report for main campus should be present');
    assert(typeof repRes.data.reports.main.patients_served === 'number');
    console.log('   ✓ Monthly reports generated accurately');

    // 13. Test Student and Personnel Separation
    console.log('13. Testing student and personnel separation in patients query...');
    const studentsRes = await request('GET', '/api/patients?type=student', null, staffToken);
    assert.strictEqual(studentsRes.status, 200);
    assert(studentsRes.data.patients.every(p => p.type === 'student'), 'All records should be students');

    const personnelRes = await request('GET', '/api/patients?type=personnel', null, staffToken);
    assert.strictEqual(personnelRes.status, 200);
    assert(personnelRes.data.patients.every(p => p.type === 'personnel' || p.type === 'faculty'), 'All records should be personnel or faculty');
    console.log('   ✓ Student and personnel separation verified');

    // 14. Test Manual Input of Patient Record (Personnel & Student)
    console.log('14. Testing manual input of patient record with dental history...');
    const testPatEmail = `roberto_${Date.now()}@univ.example`;
    const manualPatRes = await request('POST', '/api/patients', {
      name: 'Engr. Roberto Dalisay',
      type: 'personnel',
      id_no: 'EMP-' + Math.floor(10000 + Math.random() * 90000),
      unit: 'College of Engineering',
      level: 'Department Chair',
      email: testPatEmail,
      phone: '0917 555 4321',
      campus_id: 'main',
      allergies: 'Aspirin',
      conditions: ['High blood pressure'],
      medications: 'Amlodipine 5mg',
      past_treatment: ['Tooth Extraction']
    }, staffToken);
    assert.strictEqual(manualPatRes.status, 201);
    const newPatId = manualPatRes.data.id;
    assert(newPatId, 'Created patient ID must be returned');

    const editPatientRes = await request('PUT', `/api/patients/${newPatId}`, {
      name: 'Engr. Roberto Dalisay Updated',
      id_no: 'EMP-79616',
      email: testPatEmail,
      phone: '0917 555 4321',
      unit: 'College of Engineering',
      level: 'Department Chair'
    }, staffToken);
    assert.strictEqual(editPatientRes.status, 200, 'Patient details should save when optional sex and birth fields are omitted');

    const verifyNewPat = await request('GET', `/api/patients/${newPatId}`, null, staffToken);
    assert.strictEqual(verifyNewPat.data.patient.name, 'Engr. Roberto Dalisay Updated');
    assert.strictEqual(verifyNewPat.data.patient.sex, '', 'Omitted sex should remain unchanged');
    assert.strictEqual(verifyNewPat.data.patient.birth, '', 'Omitted birth should remain unchanged');
    assert.strictEqual(verifyNewPat.data.history.allergies, 'Aspirin');
    console.log('   ✓ Manual input and editing of patient details verified');

    // 15. Test a new accountless emergency visitor and a referral for an existing patient
    console.log('15. Testing the dedicated emergency walk-in workflow...');
    const newEmergencyRes = await request('POST', '/api/emergency-walkins', {
      patient_mode: 'new',
      new_patient: { name: 'Emergency Visitor Test', phone: '09170000000' },
      date: '2026-09-20',
      emergency_reason: 'Severe toothache',
      services: ['s1', 's3'],
      teeth: '47',
      notes: 'Emergency extraction completed.'
    }, dentistToken);
    assert.strictEqual(newEmergencyRes.status, 201);
    assert(newEmergencyRes.data.id, 'Emergency visit ID must be returned');
    assert(newEmergencyRes.data.new_patient, 'New emergency visitor should be identified in response');
    const emergencyVisitorId = newEmergencyRes.data.patient_id;
    const emergencyPatient = db.prepare('SELECT * FROM patients WHERE id = ?;').get(emergencyVisitorId);
    assert.strictEqual(emergencyPatient.type, 'emergency');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS count FROM users WHERE patient_id = ?;').get(emergencyVisitorId).count, 0,
      'Emergency visitors must not receive an account');
    const patientDirectory = await request('GET', '/api/patients', null, staffToken);
    assert(!patientDirectory.data.patients.some(p => p.id === emergencyVisitorId),
      'Emergency-only visitors must not appear in the registered patient directory');

    const emergencyVisitRes = await request('POST', '/api/visits', {
      patient_id: newPatId,
      date: '2026-09-21',
      source: 'Emergency Walk-in',
      consult: true,
      services: ['s1', 's3'], // Oral examination + Tooth extraction
      teeth: '47',
      notes: 'Emergency severe toothache, extraction completed. Specialist referral requested.',
      referral_to: 'City Hospital Maxillofacial Department',
      referral_reason: 'Post-extraction dry socket prevention check'
    }, dentistToken);
    assert.strictEqual(emergencyVisitRes.status, 400, 'Emergency visits must use the dedicated endpoint');

    const existingEmergencyRes = await request('POST', '/api/emergency-walkins', {
      patient_mode: 'existing',
      patient_id: newPatId,
      date: '2026-09-21',
      emergency_reason: 'Severe dental pain',
      services: ['s1', 's3'],
      teeth: '47',
      notes: 'Extraction completed.',
      referral_to: 'City Hospital Maxillofacial Department',
      referral_reason: 'Post-extraction follow-up'
    }, dentistToken);
    assert.strictEqual(existingEmergencyRes.status, 201);
    assert(existingEmergencyRes.data.id, 'Visit ID must be returned');
    assert(existingEmergencyRes.data.referral_id, 'Referral ID should be created');

    const emergencyVisitResId = existingEmergencyRes.data.id;

    const visitsList = await request('GET', `/api/visits?source=Emergency Walk-in`, null, staffToken);
    assert.strictEqual(visitsList.status, 200);
    const newVisitorVisit = visitsList.data.visits.find(v => v.id === newEmergencyRes.data.id);
    assert(newVisitorVisit, 'New emergency visitor visit should be logged');
    assert.strictEqual(newVisitorVisit.patient_name, 'Emergency Visitor Test');
    assert.strictEqual(newVisitorVisit.patient_type, 'emergency');
    assert(newVisitorVisit.notes.includes('Severe toothache'), 'Emergency complaint should be retained in visit notes');
    assert(visitsList.data.visits.some(v => v.id === emergencyVisitResId), 'Existing patient emergency visit should be logged');

    const emergencyReport = await request('GET', '/api/reports/monthly?month=2026-09', null, staffToken);
    assert.strictEqual(emergencyReport.status, 200);
    assert(emergencyReport.data.reports.main.by_type.emergency >= 1,
      'Emergency-only visitors should be reflected in patient demographics');
    console.log('   ✓ Emergency walk-in visit and dental referral verified');

    // 16. Test Management Appointment Approval Workflow
    console.log('16. Testing appointment management approval workflow...');
    const mgmtTestDate = '2026-10-28';
    const mgmtTestTime = '14:00';
    db.prepare('DELETE FROM appointments WHERE campus_id = ? AND date = ? AND time = ?;').run('main', mgmtTestDate, mgmtTestTime);

    const apptBooking = await request('POST', '/api/appointments', {
      patient_id: newPatId,
      campus_id: 'main',
      date: mgmtTestDate,
      time: mgmtTestTime,
      reason: 'Post-extraction follow up examination'
    }, staffToken);
    assert.strictEqual(apptBooking.status, 201);
    const managementApptId = apptBooking.data.id;

    // Approve by management (dentist or staff)
    const mgmtApprove = await request('PUT', `/api/appointments/${managementApptId}/status`, {
      status: 'Approved',
      notes: 'Approved by Dr. Ramon Cruz'
    }, dentistToken);
    assert.strictEqual(mgmtApprove.status, 200);

    const checkMgmtAppt = await request('GET', `/api/appointments?patient_id=${newPatId}`, null, staffToken);
    const approvedMatch = checkMgmtAppt.data.appointments.find(a => a.id === managementApptId);
    assert.strictEqual(approvedMatch.status, 'Approved');
    console.log('   ✓ Management appointment approval workflow verified');

    // 17. Test Pie Graph Services Breakdown in Monthly Reports
    console.log('17. Testing services breakdown and demographics for pie graphs...');
    const reportsMetrics = await request('GET', '/api/reports/monthly?month=2026-09&campus=main', null, staffToken);
    assert.strictEqual(reportsMetrics.status, 200);
    const mainReport = reportsMetrics.data.reports.main;
    assert(mainReport.services_by_type, 'services_by_type must be provided for pie graphs');
    assert(mainReport.services_by_type.student, 'Student services breakdown must exist');
    assert(mainReport.services_by_type.personnel, 'Personnel services breakdown must exist');
    assert(mainReport.services_by_type.all, 'Overall services breakdown must exist');
    assert(typeof mainReport.emergency_walkins === 'number', 'emergency_walkins count must be a number');
    console.log('   ✓ Pie graph services breakdown in monthly reports verified');

    console.log('\n✅ ALL 17 TEST CASES PASSED SUCCESSFULLY!');
  } finally {
    if (server) server.close();
  }
}

runTests().catch(err => {
  console.error('\n❌ Test suite failed:', err);
  if (server) server.close();
  process.exit(1);
});
