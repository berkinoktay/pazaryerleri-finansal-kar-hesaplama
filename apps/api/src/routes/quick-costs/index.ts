import { createSubApp } from '../../lib/create-hono-app';

import clearRoute from './clear.route';
import convertRoute from './convert.route';
import setRoute from './set.route';

const app = createSubApp<{ Variables: { userId: string } }>();

app.route('/', setRoute);
app.route('/', clearRoute);
app.route('/', convertRoute);

export default app;
