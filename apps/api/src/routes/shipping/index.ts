import { createSubApp } from '../../lib/create-hono-app';

import clearOwnTariff from './clear-own-tariff.route';
import getCarrierTariffs from './get-carrier-tariffs.route';
import getConfig from './get-config.route';
import importOwnTariff from './import-own-tariff.route';
import listCarriers from './list-carriers.route';
import listOwnTariff from './list-own-tariff.route';
import ownTariffTemplate from './own-tariff-template.route';
import patchConfig from './patch-config.route';
import renameOwnTariff from './rename-own-tariff.route';

const app = createSubApp<{ Variables: { userId: string } }>();

app.route('/', listCarriers);
app.route('/', getCarrierTariffs);
app.route('/', getConfig);
app.route('/', patchConfig);
app.route('/', listOwnTariff);
app.route('/', ownTariffTemplate);
app.route('/', importOwnTariff);
app.route('/', clearOwnTariff);
app.route('/', renameOwnTariff);

export default app;
