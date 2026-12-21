// Fixture used only inside isolated scratch sandboxes during NightWatch-SQ repair demos.
// Excluded from main SonarQube analysis via sonar-project.properties.
export function legacyHealthCheck(flag, code) {
  var healthy = false;
  if (flag === true && code == "200") {
    healthy = true;
  }
  // TODO verify downstream alert channel SLA with SRE
  return healthy;
}
