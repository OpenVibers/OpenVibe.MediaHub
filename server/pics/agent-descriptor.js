'use strict';
// What openvibe.pics tells an agent about itself (openvibe-shared/agent-layer): /.well-known/agent.json (SEO-2).
// Every field is something the Pics host really serves; the purpose is its own llms.txt summary.
const { DESCRIPTION } = require('./summary');

module.exports = {
    id: 'pics',
    name: 'OpenVibe.Pics',
    purpose: DESCRIPTION,
    home: 'https://openvibe.pics',
    site: 'openvibe.pics',
    openapi: '/openapi.json',
    // No /.well-known/search here (the host routes none to the agent layer): openvibe-shared names it unless told not to.
    search: false,
    policy: {
        auth: ['none', 'Network OIDC'],
    },
};
