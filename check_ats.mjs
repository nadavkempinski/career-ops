// import fetch from 'node-fetch';

const firms = [
  { name: "Terracon", url: "https://careers.terracon.com/" },
  { name: "Ninyo & Moore", url: "https://www.ninyoandmoore.com/careers/" },
  { name: "Leighton Consulting", url: "https://www.verdantas.com/" },
  { name: "Group Delta", url: "https://groupdelta.com/careers/" },
  { name: "Geocon", url: "https://www.geoconinc.com/careers/" },
  { name: "SCS Engineers", url: "https://www.scsengineers.com/careers/" },
  { name: "Geosyntec", url: "https://careers.geosyntec.com/" },
  { name: "Anchor QEA", url: "https://www.anchorqea.com/careers/" },
  { name: "Integral Consulting", url: "https://www.integral-corp.com/integral-careers/" },
  { name: "Woodard & Curran", url: "https://www.woodardcurran.com/careers/" },
  { name: "Brown and Caldwell", url: "https://www.brownandcaldwell.com/careers/" },
  { name: "Hazen and Sawyer", url: "https://www.hazenandsawyer.com/careers" },
  { name: "Carollo Engineers", url: "https://www.carollo.com/careers/" },
];

async function checkATS(firm) {
  try {
    const res = await fetch(firm.url, { redirect: 'follow' });
    const html = await res.text();
    const finalUrl = res.url;
    
    // Check for known ATS patterns in HTML
    let ats = 'unknown';
    const patterns = [
      { name: 'greenhouse', check: () => html.includes('greenhouse.io') || html.includes('boards.greenhouse.io') || finalUrl.includes('greenhouse.io') },
      { name: 'workday', check: () => html.includes('workday.com') || html.includes('myworkdayjobs.com') || finalUrl.includes('workday.com') || finalUrl.includes('myworkdayjobs.com') },
      { name: 'lever', check: () => html.includes('lever.co') || finalUrl.includes('lever.co') },
      { name: 'icims', check: () => html.includes('icims.com') || finalUrl.includes('icims.com') },
      { name: 'successfactors', check: () => html.includes('successfactors.com') || finalUrl.includes('successfactors.com') },
      { name: 'jobvite', check: () => html.includes('jobvite.com') || finalUrl.includes('jobvite.com') },
      { name: 'smartrecruiters', check: () => html.includes('smartrecruiters.com') || finalUrl.includes('smartrecruiters.com') },
      { name: 'applytojob', check: () => html.includes('applytojob.com') || finalUrl.includes('applytojob.com') },
      { name: 'paylocity', check: () => html.includes('paylocity.com') || finalUrl.includes('paylocity.com') },
      { name: 'bamboohr', check: () => html.includes('bamboohr.com') || finalUrl.includes('bamboohr.com') },
      { name: 'recruitee', check: () => html.includes('recruitee.com') || finalUrl.includes('recruitee.com') },
      { name: 'ashby', check: () => html.includes('ashbyhq.com') || finalUrl.includes('ashbyhq.com') },
      { name: 'workable', check: () => html.includes('workable.com') || finalUrl.includes('workable.com') },
      { name: 'jobvite', check: () => html.includes('jobvite.com') || finalUrl.includes('jobvite.com') },
      { name: 'eightfold', check: () => html.includes('eightfold.ai') || finalUrl.includes('eightfold.ai') },
      { name: 'phenom', check: () => html.includes('phenompeople.com') || finalUrl.includes('phenompeople.com') },
    ];
    
    for (const p of patterns) {
      if (p.check()) {
        ats = p.name;
        break;
      }
    }
    
    // Also check for script/src patterns
    if (ats === 'unknown') {
      const scripts = html.match(/src=["']([^"']+)["']/g) || [];
      for (const script of scripts) {
        if (script.includes('greenhouse')) ats = 'greenhouse';
        else if (script.includes('workday')) ats = 'workday';
        else if (script.includes('lever')) ats = 'lever';
        else if (script.includes('icims')) ats = 'icims';
        else if (script.includes('successfactors')) ats = 'successfactors';
        else if (script.includes('jobvite')) ats = 'jobvite';
        else if (script.includes('smartrecruiters')) ats = 'smartrecruiters';
        else if (script.includes('ashby')) ats = 'ashby';
        else if (script.includes('workable')) ats = 'workable';
      }
    }
    
    console.log(`${firm.name}: ${ats} (final URL: ${finalUrl})`);
  } catch (e) {
    console.log(`${firm.name}: ERROR - ${e.message}`);
  }
}

for (const firm of firms) {
  await checkATS(firm);
}