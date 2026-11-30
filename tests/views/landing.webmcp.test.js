const fs = require('fs');
const path = require('path');

// WebMCP experiment: the sign-in form on the landing page declares a tool for
// browser agents. Guard the rules: it is registered, it never auto-submits, and
// agents are told not to type the password for the user.
describe('landing.ejs WebMCP sign-in tool', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../views/landing.ejs'), 'utf8');
  const formTag = html.match(/<form id="loginForm"[^>]*>/)[0];

  test('sign-in form declares a named tool with a description', () => {
    expect(formTag).toMatch(/toolname="chatmcpspace-sign-in"/);
    expect(formTag).toMatch(/tooldescription="[^"]+"/);
  });

  test('sign-in form does not auto-submit, so the user always clicks Sign In', () => {
    expect(formTag).not.toMatch(/toolautosubmit/);
  });

  test('password field tells agents not to fill it in', () => {
    const passwordInput = html.match(/<input id="loginPassword"[^>]*>/)[0];
    expect(passwordInput).toMatch(/toolparamdescription="Leave empty/);
  });

  test('sign-in form keeps its original action and method', () => {
    expect(formTag).toMatch(/action="\/login"/);
    expect(formTag).toMatch(/method="POST"/);
  });

  test('register form is not exposed as a tool', () => {
    const registerTag = html.match(/<form id="registerForm"[^>]*>/)[0];
    expect(registerTag).not.toMatch(/toolname=/);
  });
});
