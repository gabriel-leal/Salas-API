import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { CreateRoomDto } from './dto/create-room.dto.js';
import { RoomsService } from './rooms.service.js';
import { Header } from '@nestjs/common';
import { readFile } from 'node:fs/promises';

@Controller('rooms')
export class RoomsController {
  constructor(private readonly rooms: RoomsService) {}

  @Post()
  create(@Body() dto: CreateRoomDto) {
    return this.rooms.create(dto);
  }

  @Get()
  list() {
    return this.rooms.list();
  }

  @Get('demo')
  @Header('Content-Type', 'text/html; charset=utf-8')
  demo() {
    return readFile(new URL('./demo.html', import.meta.url), 'utf8');
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string) {
    return this.rooms.get(id);
  }
}
